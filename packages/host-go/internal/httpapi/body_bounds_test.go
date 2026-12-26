package httpapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

func TestJSONBodyBounds(t *testing.T) {
	srv, _, _, _ := newTestServer(t, func(c *config.Config) { c.AuthRequired = true })
	const login = `{"username":"owner","password":"secret-pass"}`
	const password = `{"current_password":"secret-pass","new_password":"changed"}`
	padded := func(body string, size int) string {
		return body + strings.Repeat(" ", size-len(body))
	}
	var session *http.Cookie
	send := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.ContentLength = -1 // Enforce the actual byte count even for streaming requests.
		req.Header.Set("Content-Type", "application/json")
		if session != nil {
			req.AddCookie(session)
		}
		w := httptest.NewRecorder()
		srv.Config.Handler.ServeHTTP(w, req)
		return w
	}
	w := send("POST", "/api/auth/login", padded(login, 16<<10))
	if w.Code != http.StatusOK || len(w.Result().Cookies()) != 1 {
		t.Fatalf("login at the limit: status %d, expected a session", w.Code)
	}
	session = w.Result().Cookies()[0]

	for _, tc := range []struct {
		name, method, path, body string
		want                     int
	}{
		{"login garbage", "POST", "/api/auth/login", login + "!", 400},
		{"login oversized", "POST", "/api/auth/login", padded(login, 16<<10+1), 413},
		{"password oversized", "POST", "/api/auth/password", padded(`{"current_password":"wrong","new_password":"other"}`, 16<<10+1), 413},
		{"password second value", "POST", "/api/auth/password", password + " {}", 400},
		{"settings", "PATCH", "/api/settings", padded("{}", 256<<10+1), 413},
		{"key", "PUT", "/api/translation/openai/key", padded(`{"key":null}`, 512<<10+1), 413},
		{"session state", "PATCH", "/api/sessions/s/translation/state", padded(`{"enabled":true}`, 512<<10+1), 413},
		{"session request", "POST", "/api/sessions/s/translation/requests", padded("{}", 512<<10+1), 413},
		{"IM state", "PATCH", "/api/im/c/translation/state", padded(`{"enabled":true}`, 512<<10+1), 413},
		{"IM request", "POST", "/api/im/c/translation/requests", padded("{}", 512<<10+1), 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := send(tc.method, tc.path, tc.body)
			var msg struct{ Error string }
			if w.Code != tc.want || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") ||
				json.Unmarshal(w.Body.Bytes(), &msg) != nil || msg.Error == "" || w.Header().Get("Set-Cookie") != "" {
				t.Fatalf("got %d %s, want JSON error %d without a cookie", w.Code, w.Body, tc.want)
			}
		})
	}
	if w := send("POST", "/api/auth/login", login); w.Code != http.StatusOK {
		t.Errorf("rejected password requests changed the password: login status %d", w.Code)
	}
}
