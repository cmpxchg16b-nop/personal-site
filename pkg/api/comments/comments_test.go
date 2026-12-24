package comments

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	pkgauth "personal-site/pkg/auth"
	pkgmodelscomment "personal-site/pkg/models/comment"
	pkgsession "personal-site/pkg/session"
	pkgutils "personal-site/pkg/utils"
)

type recordingCommentProvider struct {
	pkgmodelscomment.CommentServiceProvider
	putMetadata    []pkgmodelscomment.RequestMetadata
	deleteMetadata []pkgmodelscomment.RequestMetadata
}

func (p *recordingCommentProvider) PutComment(ctx context.Context, c *pkgmodelscomment.Comment, lastId, userId, channelId string, metadata pkgmodelscomment.RequestMetadata) error {
	p.putMetadata = append(p.putMetadata, metadata)
	return p.CommentServiceProvider.PutComment(ctx, c, lastId, userId, channelId, metadata)
}

func (p *recordingCommentProvider) DeleteComment(ctx context.Context, channelId, commentId string, metadata pkgmodelscomment.RequestMetadata) error {
	p.deleteMetadata = append(p.deleteMetadata, metadata)
	return p.CommentServiceProvider.DeleteComment(ctx, channelId, commentId, metadata)
}

func newTestCommentsHandler(provider pkgmodelscomment.CommentServiceProvider) http.Handler {
	sm := pkgsession.NewOnMemorySessionManager()
	return pkgsession.WithSessionId(NewCommentsHandler(provider, sm), sm)
}

func requestWithSession(method, target string, body []byte, role pkgauth.Role) *http.Request {
	r := httptest.NewRequest(method, target, bytes.NewReader(body))
	ctx := context.WithValue(r.Context(), pkgutils.CtxKeySubjectId, "subject-1")
	ctx = context.WithValue(ctx, pkgutils.CtxKeySessionId, "session-1")
	ctx = context.WithValue(ctx, pkgutils.CtxKeyUsername, "display-name")
	if role != "" {
		ctx = context.WithValue(ctx, pkgutils.CtxKeyRole, role)
	}
	return r.WithContext(ctx)
}

func putCommentJSON(t *testing.T, h http.Handler, content, lastId string, role pkgauth.Role) (int, []byte) {
	t.Helper()
	body, err := json.Marshal(map[string]string{"content": content, "last_comment_id": lastId})
	if err != nil {
		t.Fatal(err)
	}
	r := requestWithSession(http.MethodPut, "/api/comments/channel/post", body, role)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Real-IP", "192.0.2.50")
	r.Header.Set("User-Agent", "creation-agent")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, r)
	return rr.Code, rr.Body.Bytes()
}

func deleteCommentRequest(h http.Handler, channelId, commentId string, role pkgauth.Role) *httptest.ResponseRecorder {
	r := requestWithSession(http.MethodDelete, "/api/comments/channel/"+channelId+"/"+commentId, nil, role)
	r.Header.Set("X-Forwarded-For", "192.0.2.60")
	r.Header.Set("User-Agent", "deletion-agent")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, r)
	return rr
}

func getComments(t *testing.T, h http.Handler) (getCommentsResponse, string) {
	t.Helper()
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/comments/channel/post", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body %q", rr.Code, rr.Body.String())
	}
	var response getCommentsResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	return response, rr.Body.String()
}

func TestCommentsHandler_AdminSoftDeleteHidesContentAndKeepsTail(t *testing.T) {
	provider := &recordingCommentProvider{CommentServiceProvider: pkgmodelscomment.NewOnMemoryCommentProvider()}
	h := newTestCommentsHandler(provider)

	status, body := putCommentJSON(t, h, "persistent audit content", "", pkgauth.RoleUser)
	if status != http.StatusCreated {
		t.Fatalf("PUT = %d, body %q", status, body)
	}
	var first commentJSON
	if err := json.Unmarshal(body, &first); err != nil {
		t.Fatal(err)
	}
	if len(provider.putMetadata) != 1 {
		t.Fatalf("Put metadata calls = %d, want 1", len(provider.putMetadata))
	}
	creation := provider.putMetadata[0]
	if creation.OperatorID != "subject-1" || creation.RealIP != "192.0.2.50" || creation.RemoteAddr != "192.0.2.1:1234" || creation.UserAgent != "creation-agent" {
		t.Fatalf("creation metadata = %+v", creation)
	}

	for _, role := range []pkgauth.Role{pkgauth.RoleUser, "", pkgauth.Role("unsupported")} {
		rr := deleteCommentRequest(h, "post", first.ID, role)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("DELETE role %q = %d, want 403", role, rr.Code)
		}
	}
	if len(provider.deleteMetadata) != 0 {
		t.Fatal("non-admin DELETE reached the provider")
	}
	if response, _ := getComments(t, h); len(response.Comments) != 1 {
		t.Fatal("non-admin DELETE changed visible comments")
	}

	rr := deleteCommentRequest(h, "post", first.ID, pkgauth.RoleAdmin)
	if rr.Code != http.StatusNoContent || rr.Body.Len() != 0 {
		t.Fatalf("admin DELETE = %d body %q, want empty 204", rr.Code, rr.Body.String())
	}
	if len(provider.deleteMetadata) != 1 {
		t.Fatalf("Delete metadata calls = %d, want 1", len(provider.deleteMetadata))
	}
	deletion := provider.deleteMetadata[0]
	if deletion.OperatorID != "subject-1" || deletion.RealIP != "192.0.2.60" || deletion.RemoteAddr != "192.0.2.1:1234" || deletion.UserAgent != "deletion-agent" {
		t.Fatalf("deletion metadata = %+v", deletion)
	}

	response, raw := getComments(t, h)
	if len(response.Comments) != 0 || response.LastCommentID != first.ID {
		t.Fatalf("GET after delete = %+v, want no comments and tail %q", response, first.ID)
	}
	for _, privateValue := range []string{"persistent audit content", "real_ip", "remote_addr", "user_agent", "operator_id", "creation_audit", "deletion_audit"} {
		if strings.Contains(raw, privateValue) {
			t.Fatalf("GET exposed private audit value %q: %s", privateValue, raw)
		}
	}

	if rr := deleteCommentRequest(h, "post", first.ID, pkgauth.RoleAdmin); rr.Code != http.StatusNoContent {
		t.Fatalf("repeat DELETE = %d, want 204", rr.Code)
	}
	if rr := deleteCommentRequest(h, "post", "missing", pkgauth.RoleAdmin); rr.Code != http.StatusNotFound {
		t.Fatalf("unknown DELETE = %d, want 404", rr.Code)
	}
	if rr := deleteCommentRequest(h, "other", first.ID, pkgauth.RoleAdmin); rr.Code != http.StatusBadRequest {
		t.Fatalf("cross-channel DELETE = %d, want 400", rr.Code)
	}

	status, body = putCommentJSON(t, h, "after deleted tail", response.LastCommentID, pkgauth.RoleUser)
	if status != http.StatusCreated {
		t.Fatalf("PUT after deleted tail = %d, body %q", status, body)
	}
	var second commentJSON
	if err := json.Unmarshal(body, &second); err != nil {
		t.Fatal(err)
	}
	if second.LastCommentID != first.ID || second.SerialNumber != 1 {
		t.Fatalf("second parent/serial = %q/%d, want %q/1", second.LastCommentID, second.SerialNumber, first.ID)
	}
	response, _ = getComments(t, h)
	if len(response.Comments) != 1 || response.Comments[0].ID != second.ID || response.LastCommentID != second.ID {
		t.Fatalf("final GET = %+v, want only second", response)
	}
}

func TestCommentsHandler_DeleteWithoutIdentityIsUnauthorized(t *testing.T) {
	h := newTestCommentsHandler(pkgmodelscomment.NewOnMemoryCommentProvider())
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/comments/channel/post/missing", nil))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("DELETE without identity = %d, want 401", rr.Code)
	}
}
