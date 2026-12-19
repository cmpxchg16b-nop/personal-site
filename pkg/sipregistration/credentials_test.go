package sipregistration

import (
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/siptunnel"
)

func newTestAuthority(t *testing.T) *CredentialAuthority {
	t.Helper()
	manager := NewManager(slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = manager.Close() })
	return NewCredentialAuthority(manager)
}

func request(op, id, input string) *siptunnel.CredentialRequest {
	req := &siptunnel.CredentialRequest{RequestID: "r-" + op, Op: op, ID: id}
	if input != "" {
		req.Input = json.RawMessage(input)
	}
	return req
}

func TestCredentialAuthorityCRUD(t *testing.T) {
	authority := newTestAuthority(t)

	created := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpCreate, "",
		`{"server":"PBX.Example","username":"1001","password":"top-secret","transport":"udp","enabled":false}`))
	if created.RequestID != "r-create" || created.Status != 201 || created.Credential == nil {
		t.Fatalf("create = %+v, want a 201 with the credential", created)
	}
	id := created.Credential.ID
	if id == "" || created.Credential.SIPURI != "sip:1001@pbx.example" || created.Credential.Enabled {
		t.Fatalf("created credential = %+v", created.Credential)
	}
	if created.Credential.Registration.State != string(RegistrationDisabled) {
		t.Fatalf("registration state = %q, want disabled", created.Credential.Registration.State)
	}
	// A response never carries the password, whatever its JSON shape.
	encoded, err := json.Marshal(created)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "top-secret") || strings.Contains(string(encoded), "password") {
		t.Fatalf("response leaks the password: %s", encoded)
	}

	list := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpList, "", ""))
	if list.Status != 200 || len(list.Credentials) != 1 || list.Credentials[0].ID != id {
		t.Fatalf("list = %+v, want the single credential", list)
	}
	got := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpGet, id, ""))
	if got.Status != 200 || got.Credential == nil || got.Credential.ID != id {
		t.Fatalf("get = %+v", got)
	}

	// An update with a blank password and no enabled flag preserves both.
	updated := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpUpdate, id,
		`{"server":"new.example:5070","username":"1001","password":"","transport":"tcp"}`))
	if updated.Status != 200 || updated.Credential == nil || updated.Credential.Server != "new.example:5070" ||
		updated.Credential.Transport != "tcp" || updated.Credential.Enabled {
		t.Fatalf("update = %+v, want the replaced configuration with enabled preserved", updated)
	}
	stored, err := authority.manager.Get("user-alice", id)
	if err != nil || stored.Password != "top-secret" {
		t.Fatalf("stored credential = %+v, %v, want the preserved password", stored, err)
	}

	// An explicit enabled flag is applied.
	enabled := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpUpdate, id,
		`{"server":"new.example:5070","username":"1001","password":"","transport":"tcp","enabled":false}`))
	if enabled.Status != 200 || enabled.Credential == nil || enabled.Credential.Enabled {
		t.Fatalf("explicit enabled = %+v", enabled)
	}

	deleted := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpDelete, id, ""))
	if deleted.Status != 204 || deleted.Credential != nil {
		t.Fatalf("delete = %+v, want 204", deleted)
	}
	if got := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpGet, id, "")); got.Status != 404 || got.Err == "" {
		t.Fatalf("get after delete = %+v, want 404", got)
	}
}

func TestCredentialAuthorityIsolatesOwners(t *testing.T) {
	authority := newTestAuthority(t)
	created := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpCreate, "",
		`{"server":"pbx.example","username":"1001","password":"secret","transport":"udp","enabled":false}`))
	id := created.Credential.ID

	if list := authority.HandleCredentials("user-bob", request(siptunnel.CredentialOpList, "", "")); list.Status != 200 || len(list.Credentials) != 0 {
		t.Fatalf("bob's list = %+v, want empty", list)
	}
	for _, op := range []string{siptunnel.CredentialOpGet, siptunnel.CredentialOpDelete} {
		if resp := authority.HandleCredentials("user-bob", request(op, id, "")); resp.Status != 404 {
			t.Fatalf("bob's %s = %+v, want 404", op, resp)
		}
	}
	if resp := authority.HandleCredentials("user-bob", request(siptunnel.CredentialOpUpdate, id,
		`{"server":"evil.example","username":"1001","password":"x","transport":"udp","enabled":false}`)); resp.Status != 404 {
		t.Fatalf("bob's update = %+v, want 404", resp)
	}
	if _, err := authority.manager.Get("user-alice", id); err != nil {
		t.Fatalf("alice's credential did not survive bob's attempts: %v", err)
	}

	// No identity means no owner: the request never reaches the manager.
	if resp := authority.HandleCredentials(ss.UserId("  "), request(siptunnel.CredentialOpList, "", "")); resp.Status != 401 {
		t.Fatalf("ownerless list = %+v, want 401", resp)
	}
}

func TestCredentialAuthorityErrors(t *testing.T) {
	authority := newTestAuthority(t)
	created := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpCreate, "",
		`{"server":"pbx.example","username":"1001","password":"secret","transport":"udp","enabled":false}`))
	if created.Status != 201 {
		t.Fatalf("create = %+v", created)
	}

	for _, tc := range []struct {
		name   string
		req    *siptunnel.CredentialRequest
		status int
	}{
		{"unknown operation", request("frobnicate", "", ""), 400},
		{"unknown field", request(siptunnel.CredentialOpCreate, "", `{"server":"pbx.example","username":"1002","unknown":true}`), 400},
		{"missing input", request(siptunnel.CredentialOpCreate, "", ""), 400},
		{"trailing content", request(siptunnel.CredentialOpCreate, "", `{"server":"a","username":"b"} {}`), 400},
		{"invalid transport", request(siptunnel.CredentialOpCreate, "", `{"server":"pbx.example","username":"1002","transport":"carrier-pigeon"}`), 400},
		{"invalid server", request(siptunnel.CredentialOpCreate, "", `{"server":"","username":"1002"}`), 400},
		{"duplicate AOR", request(siptunnel.CredentialOpCreate, "", `{"server":"pbx.example","username":"1001","password":"x","transport":"udp"}`), 409},
		{"unknown credential", request(siptunnel.CredentialOpGet, "nope", ""), 404},
		{"nil request", nil, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp := authority.HandleCredentials("user-alice", tc.req)
			if resp.Status != tc.status || resp.Err == "" {
				t.Fatalf("response = %+v, want status %d with an error", resp, tc.status)
			}
		})
	}

	// The per-user quota answers 429.
	for i := 0; i < 8; i++ {
		resp := authority.HandleCredentials("user-bob", request(siptunnel.CredentialOpCreate, "",
			`{"server":"pbx.example","username":"200`+string(rune('0'+i))+`","password":"x","transport":"udp","enabled":false}`))
		if resp.Status != 201 {
			t.Fatalf("create %d = %+v, want 201", i, resp)
		}
	}
	if resp := authority.HandleCredentials("user-bob", request(siptunnel.CredentialOpCreate, "",
		`{"server":"pbx.example","username":"2009","password":"x","transport":"udp","enabled":false}`)); resp.Status != 429 {
		t.Fatalf("quota response = %+v, want 429", resp)
	}

	// A closed manager answers 503 to a mutation.
	if err := authority.manager.Close(); err != nil {
		t.Fatal(err)
	}
	if resp := authority.HandleCredentials("user-alice", request(siptunnel.CredentialOpCreate, "",
		`{"server":"pbx.example","username":"3001","password":"x","transport":"udp","enabled":false}`)); resp.Status != 503 {
		t.Fatalf("closed manager response = %+v, want 503", resp)
	}
}
