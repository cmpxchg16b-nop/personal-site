package sipregistration

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/siptunnel"
)

// maxCredentialInputBytes bounds one credential request's input, the tunnel
// counterpart of the former HTTP handler's body limit.
const maxCredentialInputBytes = 16 << 10

// CredentialAuthority answers the tunnel's credential-management requests
// against a Manager. The owner is the authenticated identity the transport
// stamped on the request; it is never read from the request itself.
type CredentialAuthority struct {
	manager *Manager
}

// NewCredentialAuthority wraps manager for the sip tunnel's credential RPC.
func NewCredentialAuthority(manager *Manager) *CredentialAuthority {
	return &CredentialAuthority{manager: manager}
}

// HandleCredentials executes one credential request and maps its outcome to a
// tunnel response. It runs on the tunnel's credential workers, so it may
// block for the lifetime of a credential replacement.
func (a *CredentialAuthority) HandleCredentials(ownerID ss.UserId, request *siptunnel.CredentialRequest) *siptunnel.CredentialResponse {
	if request == nil {
		return credentialFailure("", http.StatusBadRequest, errors.New("missing credential request"))
	}
	owner := strings.TrimSpace(string(ownerID))
	if owner == "" {
		return credentialFailure(request.RequestID, http.StatusUnauthorized, errors.New("session carries no identity"))
	}
	switch request.Op {
	case siptunnel.CredentialOpList:
		credentials := a.manager.List(owner)
		response := &siptunnel.CredentialResponse{
			RequestID:   request.RequestID,
			Status:      http.StatusOK,
			Credentials: make([]siptunnel.Credential, 0, len(credentials)),
		}
		for _, credential := range credentials {
			response.Credentials = append(response.Credentials, tunnelCredentialOf(credential))
		}
		return response
	case siptunnel.CredentialOpGet:
		credential, err := a.manager.Get(owner, request.ID)
		if err != nil {
			return credentialError(request.RequestID, err)
		}
		return &siptunnel.CredentialResponse{
			RequestID:  request.RequestID,
			Status:     http.StatusOK,
			Credential: tunnelCredentialPointer(credential),
		}
	case siptunnel.CredentialOpCreate:
		input, err := decodeCredentialInput(request.Input)
		if err != nil {
			return credentialFailure(request.RequestID, http.StatusBadRequest, err)
		}
		enabled := true
		if input.Enabled != nil {
			enabled = *input.Enabled
		}
		credential, err := a.manager.Create(owner, credentialInputOf(input, enabled))
		if err != nil {
			return credentialError(request.RequestID, err)
		}
		return &siptunnel.CredentialResponse{
			RequestID:  request.RequestID,
			Status:     http.StatusCreated,
			Credential: tunnelCredentialPointer(credential),
		}
	case siptunnel.CredentialOpUpdate:
		input, err := decodeCredentialInput(request.Input)
		if err != nil {
			return credentialFailure(request.RequestID, http.StatusBadRequest, err)
		}
		enabled := false
		preserveEnabled := input.Enabled == nil
		if input.Enabled != nil {
			enabled = *input.Enabled
		}
		desired := credentialInputOf(input, enabled)
		desired.PreserveEnabled = preserveEnabled
		credential, err := a.manager.Update(owner, request.ID, desired)
		if err != nil {
			return credentialError(request.RequestID, err)
		}
		return &siptunnel.CredentialResponse{
			RequestID:  request.RequestID,
			Status:     http.StatusOK,
			Credential: tunnelCredentialPointer(credential),
		}
	case siptunnel.CredentialOpDelete:
		if err := a.manager.Delete(owner, request.ID); err != nil {
			return credentialError(request.RequestID, err)
		}
		return &siptunnel.CredentialResponse{RequestID: request.RequestID, Status: http.StatusNoContent}
	default:
		return credentialFailure(request.RequestID, http.StatusBadRequest, errors.New("unknown credential operation"))
	}
}

// decodeCredentialInput strictly decodes the request's input: unknown fields
// and trailing content are rejected, exactly as the former REST handler did.
func decodeCredentialInput(raw json.RawMessage) (siptunnel.CredentialInput, error) {
	var input siptunnel.CredentialInput
	if len(raw) == 0 {
		return input, errors.New("invalid request body: a credential input object is required")
	}
	if len(raw) > maxCredentialInputBytes {
		return input, errors.New("invalid request body: the credential input is too large")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return siptunnel.CredentialInput{}, errors.New("invalid request body: " + err.Error())
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return siptunnel.CredentialInput{}, errors.New("invalid request body: the input must contain one JSON object")
	}
	return input, nil
}

func credentialInputOf(input siptunnel.CredentialInput, enabled bool) Input {
	return Input{
		Server:    input.Server,
		Username:  input.Username,
		Password:  input.Password,
		Transport: Transport(input.Transport),
		Enabled:   enabled,
	}
}

func tunnelCredentialOf(credential Credential) siptunnel.Credential {
	return siptunnel.Credential{
		ID:        credential.ID,
		SIPURI:    credential.SIPURI,
		Server:    credential.Server,
		Username:  credential.Username,
		Transport: string(credential.Transport),
		Enabled:   credential.Enabled,
		Registration: siptunnel.Registration{
			State:        string(credential.Registration.State),
			LastError:    credential.Registration.LastError,
			Attempts:     credential.Registration.Attempts,
			RegisteredAt: tunnelTime(credential.Registration.RegisteredAt),
			ExpiresAt:    tunnelTime(credential.Registration.ExpiresAt),
			RetryAt:      tunnelTime(credential.Registration.RetryAt),
		},
	}
}

func tunnelCredentialPointer(credential Credential) *siptunnel.Credential {
	out := tunnelCredentialOf(credential)
	return &out
}

func tunnelTime(value *time.Time) *string {
	if value == nil {
		return nil
	}
	utc := value.UTC().Format(time.RFC3339Nano)
	return &utc
}

func credentialError(requestID string, err error) *siptunnel.CredentialResponse {
	status := http.StatusInternalServerError
	switch {
	case errors.Is(err, ErrInvalidInput):
		status = http.StatusBadRequest
	case errors.Is(err, ErrNotFound):
		status = http.StatusNotFound
	case errors.Is(err, ErrConflict):
		status = http.StatusConflict
	case errors.Is(err, ErrQuota):
		status = http.StatusTooManyRequests
	case errors.Is(err, ErrClosed):
		status = http.StatusServiceUnavailable
	}
	return credentialFailure(requestID, status, err)
}

func credentialFailure(requestID string, status int, err error) *siptunnel.CredentialResponse {
	return &siptunnel.CredentialResponse{RequestID: requestID, Status: status, Err: err.Error()}
}
