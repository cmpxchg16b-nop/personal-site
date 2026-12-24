package comment

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

const maxMongoCommentIDCollisions = 3

// MongoCommentProvider stores comments and private audit records in MongoDB.
// The unique (channel_id, last_comment_id) index makes each single-document
// insert an atomic "this parent has no successor yet" operation, including the
// channel root whose parent id is empty.
type MongoCommentProvider struct {
	client   *mongo.Client
	comments *mongo.Collection
}

type mongoCommentDocument struct {
	Comment       `bson:",inline"`
	CreationAudit auditRecord  `bson:"creation_audit"`
	DeletionAudit *auditRecord `bson:"deletion_audit,omitempty"`
}

var _ CommentServiceProvider = (*MongoCommentProvider)(nil)

// NewMongoCommentProvider connects, verifies the server, and creates the
// indexes required for chain integrity before serving requests.
func NewMongoCommentProvider(ctx context.Context, uri string, database string) (*MongoCommentProvider, error) {
	if uri == "" {
		return nil, errors.New("comment: MongoDB URI is empty")
	}
	if database == "" {
		return nil, errors.New("comment: MongoDB database name is empty")
	}
	client, err := mongo.Connect(ctx, options.Client().ApplyURI(uri))
	if err != nil {
		return nil, fmt.Errorf("comment: connect MongoDB: %w", err)
	}
	provider := &MongoCommentProvider{
		client:   client,
		comments: client.Database(database).Collection("comments"),
	}
	if err := client.Ping(ctx, nil); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, fmt.Errorf("comment: ping MongoDB: %w", err)
	}
	indexes := []mongo.IndexModel{
		{
			Keys: bson.D{
				{Key: "channel_id", Value: 1},
				{Key: "last_comment_id", Value: 1},
			},
			Options: options.Index().SetName("one_successor").SetUnique(true),
		},
		{
			Keys: bson.D{
				{Key: "channel_id", Value: 1},
				{Key: "serial_number", Value: 1},
			},
			Options: options.Index().SetName("channel_serial_order"),
		},
	}
	if _, err := provider.comments.Indexes().CreateMany(ctx, indexes); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, fmt.Errorf("comment: create MongoDB indexes: %w", err)
	}
	return provider, nil
}

// Close releases the MongoDB client. Stored comments and audit records remain
// in MongoDB and are available to a later provider instance.
func (p *MongoCommentProvider) Close(ctx context.Context) error {
	return p.client.Disconnect(ctx)
}

func (p *MongoCommentProvider) GetCommentsByChannelId(ctx context.Context, _ string, channelId string) <-chan CommentDataEvent {
	filter := bson.D{
		{Key: "channel_id", Value: channelId},
		{Key: "deletion_audit", Value: bson.D{{Key: "$exists", Value: false}}},
	}
	cursor, err := p.comments.Find(ctx, filter, options.Find().SetSort(bson.D{{Key: "serial_number", Value: 1}}))
	if err != nil {
		return commentErrorStream(fmt.Errorf("comment: find channel %q comments: %w", channelId, err))
	}
	defer cursor.Close(ctx)

	var documents []mongoCommentDocument
	if err := cursor.All(ctx, &documents); err != nil {
		return commentErrorStream(fmt.Errorf("comment: decode channel %q comments: %w", channelId, err))
	}
	out := make(chan CommentDataEvent, len(documents))
	for i := range documents {
		out <- CommentDataEvent{Comment: &documents[i].Comment}
	}
	close(out)
	return out
}

func commentErrorStream(err error) <-chan CommentDataEvent {
	out := make(chan CommentDataEvent, 1)
	out <- CommentDataEvent{Err: err}
	close(out)
	return out
}

func (p *MongoCommentProvider) GetLastCommentId(ctx context.Context, channelId string) (string, error) {
	var result struct {
		ID string `bson:"_id"`
	}
	err := p.comments.FindOne(
		ctx,
		bson.D{{Key: "channel_id", Value: channelId}},
		options.FindOne().SetSort(bson.D{{Key: "serial_number", Value: -1}}).SetProjection(bson.D{{Key: "_id", Value: 1}}),
	).Decode(&result)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("comment: find channel %q tail: %w", channelId, err)
	}
	return result.ID, nil
}

func (p *MongoCommentProvider) PutComment(ctx context.Context, newComment *Comment, lastCommentId string, requestingUser string, channelId string, metadata RequestMetadata) error {
	if newComment == nil {
		return errors.New("comment: PutComment called with a nil newComment")
	}
	mimeType := newComment.MIMEType
	if mimeType == "" {
		mimeType = MIMETypeTextPlain
	}
	if mimeType != MIMETypeTextPlain {
		return fmt.Errorf("comment: %q: %w (only %q is supported)",
			newComment.MIMEType, ErrUnsupportedMIMEType, MIMETypeTextPlain)
	}

	var prev *Comment
	if lastCommentId != "" {
		var parent mongoCommentDocument
		err := p.comments.FindOne(ctx, bson.D{{Key: "_id", Value: lastCommentId}}).Decode(&parent)
		if errors.Is(err, mongo.ErrNoDocuments) {
			return fmt.Errorf("comment: last comment id %q: %w", lastCommentId, ErrCommentNotFound)
		}
		if err != nil {
			return fmt.Errorf("comment: load last comment %q: %w", lastCommentId, err)
		}
		if parent.ChannelId != channelId {
			return fmt.Errorf("comment: last comment %q is in channel %q, not %q: %w",
				lastCommentId, parent.ChannelId, channelId, ErrCommentChannelMismatch)
		}
		prev = &parent.Comment
	}

	var serial uint64
	if prev != nil {
		serial = prev.SerialNumber + 1
	}
	now := uint64(time.Now().Unix())
	newComment.Id = uuid.NewString()
	newComment.CreationTime = now
	newComment.LastModified = now
	newComment.MIMEType = mimeType
	newComment.RichContent = []byte(newComment.Content)
	newComment.ChannelId = channelId
	newComment.UserId = requestingUser
	newComment.SerialNumber = serial
	newComment.LastCommentId = lastCommentId
	creationAudit := newAuditRecord(metadata, now)

	for attempt := 0; attempt < maxMongoCommentIDCollisions; attempt++ {
		document := mongoCommentDocument{Comment: *newComment, CreationAudit: creationAudit}
		_, err := p.comments.InsertOne(ctx, document)
		if err == nil {
			return nil
		}
		if !mongo.IsDuplicateKeyError(err) {
			return fmt.Errorf("comment: insert into channel %q: %w", channelId, err)
		}

		// A successor under the same parent means another append won the CAS.
		// Otherwise the duplicate is the random _id; retry with a fresh UUID.
		var successor struct {
			ID string `bson:"_id"`
		}
		lookupErr := p.comments.FindOne(ctx, bson.D{
			{Key: "channel_id", Value: channelId},
			{Key: "last_comment_id", Value: lastCommentId},
		}, options.FindOne().SetProjection(bson.D{{Key: "_id", Value: 1}})).Decode(&successor)
		if lookupErr == nil {
			return fmt.Errorf("comment: channel %q: %w", channelId, ErrStaleLastComment)
		}
		if !errors.Is(lookupErr, mongo.ErrNoDocuments) {
			return fmt.Errorf("comment: classify duplicate insert into channel %q: %w", channelId, lookupErr)
		}
		newComment.Id = uuid.NewString()
	}
	return fmt.Errorf("comment: channel %q: repeated comment id collisions", channelId)
}

func (p *MongoCommentProvider) DeleteComment(ctx context.Context, channelId string, commentId string, metadata RequestMetadata) error {
	deletionAudit := newAuditRecord(metadata, uint64(time.Now().Unix()))
	filter := bson.D{
		{Key: "_id", Value: commentId},
		{Key: "channel_id", Value: channelId},
		{Key: "deletion_audit", Value: bson.D{{Key: "$exists", Value: false}}},
	}
	result, err := p.comments.UpdateOne(ctx, filter, bson.D{
		{Key: "$set", Value: bson.D{{Key: "deletion_audit", Value: deletionAudit}}},
	})
	if err != nil {
		return fmt.Errorf("comment: soft-delete %q: %w", commentId, err)
	}
	if result.MatchedCount == 1 {
		return nil
	}

	var stored mongoCommentDocument
	err = p.comments.FindOne(ctx, bson.D{{Key: "_id", Value: commentId}}).Decode(&stored)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return fmt.Errorf("comment: id %q: %w", commentId, ErrCommentNotFound)
	}
	if err != nil {
		return fmt.Errorf("comment: load soft-deleted comment %q: %w", commentId, err)
	}
	if stored.ChannelId != channelId {
		return fmt.Errorf("comment: comment %q is in channel %q, not %q: %w",
			commentId, stored.ChannelId, channelId, ErrCommentChannelMismatch)
	}
	if stored.DeletionAudit != nil {
		// Idempotent delete: the first audit record remains authoritative.
		return nil
	}
	return fmt.Errorf("comment: soft-delete %q did not match an unchanged comment", commentId)
}
