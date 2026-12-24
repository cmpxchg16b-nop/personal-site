package comment

import (
	"context"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"go.mongodb.org/mongo-driver/bson"
)

func mongoTestURI(t *testing.T) string {
	t.Helper()
	uri := os.Getenv("MONGODB_TEST_URI")
	if uri == "" {
		t.Skip("MONGODB_TEST_URI is not set; skipping MongoDB integration test")
	}
	return uri
}

func TestMongoCommentProvider_PersistsSoftDeleteAndAuditAcrossReconnect(t *testing.T) {
	ctx := context.Background()
	database := "comment_test_" + uuid.NewString()
	firstProvider, err := NewMongoCommentProvider(ctx, mongoTestURI(t), database)
	if err != nil {
		t.Fatalf("new first provider: %v", err)
	}

	creationMetadata := RequestMetadata{OperatorID: "author-subject", RealIP: "192.0.2.30", RemoteAddr: "192.0.2.30:1234", UserAgent: "author-agent"}
	first := &Comment{Content: "persistent first"}
	if err := firstProvider.PutComment(ctx, first, "", "author", "post", creationMetadata); err != nil {
		t.Fatal(err)
	}
	second := &Comment{Content: "persistent second"}
	if err := putComment(firstProvider, second, first.Id, "author", "post"); err != nil {
		t.Fatal(err)
	}
	deleteMetadata := RequestMetadata{OperatorID: "admin-subject", RealIP: "192.0.2.40", RemoteAddr: "192.0.2.40:1234", UserAgent: "admin-agent"}
	if err := firstProvider.DeleteComment(ctx, "post", second.Id, deleteMetadata); err != nil {
		t.Fatal(err)
	}
	if err := firstProvider.Close(ctx); err != nil {
		t.Fatalf("close first provider: %v", err)
	}

	provider, err := NewMongoCommentProvider(ctx, mongoTestURI(t), database)
	if err != nil {
		t.Fatalf("reconnect provider: %v", err)
	}
	t.Cleanup(func() {
		_ = provider.comments.Database().Drop(context.Background())
		_ = provider.Close(context.Background())
	})

	visible := collectComments(t, provider, "post")
	if len(visible) != 1 || visible[0].Id != first.Id {
		t.Fatalf("visible after reconnect = %+v, want only first", visible)
	}
	if tail := lastCommentId(t, provider, "post"); tail != second.Id {
		t.Fatalf("tail after reconnect = %q, want deleted second %q", tail, second.Id)
	}

	var secondDocument mongoCommentDocument
	if err := provider.comments.FindOne(ctx, bson.D{{Key: "_id", Value: second.Id}}).Decode(&secondDocument); err != nil {
		t.Fatal(err)
	}
	if secondDocument.Content != "persistent second" || secondDocument.LastCommentId != first.Id || secondDocument.SerialNumber != 1 {
		t.Fatalf("soft delete altered stored comment = %+v", secondDocument.Comment)
	}
	if secondDocument.LastModified != secondDocument.CreationTime {
		t.Fatalf("soft delete altered LastModified = %d, creation %d", secondDocument.LastModified, secondDocument.CreationTime)
	}
	if secondDocument.DeletionAudit == nil {
		t.Fatal("deletion audit is missing")
	}
	if got := *secondDocument.DeletionAudit; got.OperatorID != deleteMetadata.OperatorID || got.RealIP != deleteMetadata.RealIP || got.RemoteAddr != deleteMetadata.RemoteAddr || got.UserAgent != deleteMetadata.UserAgent || got.At == 0 {
		t.Fatalf("deletion audit = %+v, want %+v", got, deleteMetadata)
	}
	var firstDocument mongoCommentDocument
	if err := provider.comments.FindOne(ctx, bson.D{{Key: "_id", Value: first.Id}}).Decode(&firstDocument); err != nil {
		t.Fatal(err)
	}
	if got := firstDocument.CreationAudit; got.OperatorID != creationMetadata.OperatorID || got.RealIP != creationMetadata.RealIP || got.RemoteAddr != creationMetadata.RemoteAddr || got.UserAgent != creationMetadata.UserAgent || got.At != first.CreationTime {
		t.Fatalf("creation audit = %+v, want %+v", got, creationMetadata)
	}

	third := &Comment{Content: "after reconnect"}
	if err := putComment(provider, third, second.Id, "author", "post"); err != nil {
		t.Fatalf("append onto deleted tail after reconnect: %v", err)
	}
	if third.SerialNumber != 2 || third.LastCommentId != second.Id {
		t.Fatalf("third serial/parent = %d/%q, want 2/%q", third.SerialNumber, third.LastCommentId, second.Id)
	}

	indexCursor, err := provider.comments.Indexes().List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var indexes []bson.M
	if err := indexCursor.All(ctx, &indexes); err != nil {
		t.Fatal(err)
	}
	foundUniqueParent := false
	for _, index := range indexes {
		if index["name"] == "one_successor" {
			foundUniqueParent = index["unique"] == true
			if _, partial := index["partialFilterExpression"]; partial {
				t.Fatal("one_successor must not be partial; soft-deleted nodes still reserve their parent link")
			}
		}
	}
	if !foundUniqueParent {
		t.Fatal("one_successor unique index is missing or not unique")
	}
}

func TestMongoCommentProvider_UniqueParentAllowsOneRoot(t *testing.T) {
	ctx := context.Background()
	database := "comment_test_" + uuid.NewString()
	provider, err := NewMongoCommentProvider(ctx, mongoTestURI(t), database)
	if err != nil {
		t.Fatalf("new provider: %v", err)
	}
	t.Cleanup(func() {
		_ = provider.comments.Database().Drop(context.Background())
		_ = provider.Close(context.Background())
	})

	const contenders = 12
	var successes atomic.Int32
	var stale atomic.Int32
	var wg sync.WaitGroup
	for range contenders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := putComment(provider, &Comment{Content: "competing root"}, "", "author", "post")
			switch {
			case err == nil:
				successes.Add(1)
			case errors.Is(err, ErrStaleLastComment):
				stale.Add(1)
			default:
				t.Errorf("PutComment: %v", err)
			}
		}()
	}
	wg.Wait()
	if successes.Load() != 1 || stale.Load() != contenders-1 {
		t.Fatalf("success/stale = %d/%d, want 1/%d", successes.Load(), stale.Load(), contenders-1)
	}
	if got := collectComments(t, provider, "post"); len(got) != 1 {
		t.Fatalf("stored roots = %d, want exactly one", len(got))
	}
}
