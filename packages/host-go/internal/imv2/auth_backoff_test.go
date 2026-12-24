package imv2

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func doAuthTestJSON(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, reader)
	req.Host = "127.0.0.1:8990"
	req.Header.Set("Origin", "http://127.0.0.1:8990")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestIsRemoteAuthFailureClassification(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{
			name: "v1 401 AUTH_INVALID_SIGNATURE",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthInvalidSignature, Message: "Unknown device_id or invalid Ed25519 signature."},
			want: true,
		},
		{
			name: "v1 401 AUTH_DEVICE_REVOKED",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthDeviceRevoked, Message: "device revoked"},
			want: true,
		},
		{
			name: "v1 401 AUTH_TOKEN_REVOKED",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.ServerErrorCode("AUTH_TOKEN_REVOKED"), Message: "token revoked"},
			want: true,
		},
		{
			name: "v1 403 AUTH_MEMBER_OFFBOARDED",
			err:  &im.ServerError{Status: http.StatusForbidden, Code: im.CodeAuthMemberOffboarded, Message: "member offboarded"},
			want: true,
		},
		{
			name: "v1 retryable 401 AUTH_TIMESTAMP_SKEW",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthTimestampSkew, Message: "clock skew"},
			want: false,
		},
		{
			name: "v1 retryable 401 AUTH_NONCE_REPLAY",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthNonceReplay, Message: "nonce replay"},
			want: false,
		},
		{
			name: "v1 500 internal error",
			err:  &im.ServerError{Status: http.StatusInternalServerError, Code: im.CodeInternalError, Message: "boom"},
			want: false,
		},
		{
			name: "v2 contract Unauthenticated",
			err:  &contract.Error{Code: contract.Unauthenticated, Message: "unknown device"},
			want: true,
		},
		{
			name: "v2 sdk wrapped 401 body as Invalid",
			err:  &contract.Error{Code: contract.Invalid, Message: "401 Unauthorized"},
			want: true,
		},
		{
			name: "v2 conversation-scoped Forbidden",
			err:  &contract.Error{Code: contract.Forbidden, Message: "not conversation member"},
			want: false,
		},
	}

	for _, tc := range cases {
		if got := isRemoteAuthFailure(tc.err); got != tc.want {
			t.Errorf("%s: isRemoteAuthFailure(%v) = %v, want %v", tc.name, tc.err, got, tc.want)
		}
	}
}
