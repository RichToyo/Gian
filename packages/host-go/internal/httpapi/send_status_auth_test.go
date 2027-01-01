package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

func TestSendStatusAlwaysRequiresAuthentication(t *testing.T) {
	for _, desktop := range []bool{false, true} {
		cfg := config.Config{}
		if desktop {
			cfg.DesktopToken = "desktop-secret"
		}
		api := NewHandler(ServerDeps{Config: cfg, ValidateToken: func(token string) (string, bool) { return "owner", token == "session-secret" }, RegisterSessionRoutes: func(mux *http.ServeMux) {
			mux.HandleFunc("GET /api/sessions/{id}/sends/{sendId}", func(w http.ResponseWriter, r *http.Request) {
				writeJSON(w, 200, map[string]string{"status": "unknown"})
			})
		}})
		for _, credential := range []string{"none", "invalid", "bearer", "cookie", "desktop"} {
			t.Run(credential, func(t *testing.T) {
				req := httptest.NewRequest("GET", "/api/sessions/session/sends/send", nil)
				switch credential {
				case "invalid":
					req.Header.Set("Authorization", "Bearer wrong")
				case "bearer":
					req.Header.Set("Authorization", "Bearer session-secret")
				case "cookie":
					req.AddCookie(&http.Cookie{Name: "gian_session", Value: "session-secret"})
				case "desktop":
					req.Header.Set(DesktopTokenHeader, "desktop-secret")
				}
				if desktop && credential != "desktop" {
					req.Header.Set(DesktopTokenHeader, "desktop-secret")
				}
				w := httptest.NewRecorder()
				api.ServeHTTP(w, req)
				want := 401
				if credential == "bearer" || credential == "cookie" || desktop {
					want = 200
				}
				if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("desktop=%t credential=%s: %d %v", desktop, credential, w.Code, w.Header())
				}
			})
		}
		_ = api.Close()
	}
}

func TestSendStatusEscapedPathsCannotBypassAuth(t *testing.T) {
	for _, path := range []string{"/api/sessions/session/sends/part%2Fpart", "/api/sessions/part%2Fpart/sends/send"} {
		api := NewHandler(ServerDeps{RegisterSessionRoutes: func(mux *http.ServeMux) {
			mux.HandleFunc("GET /api/sessions/{id}/sends/{sendId}", func(w http.ResponseWriter, r *http.Request) {
				writeJSON(w, 200, map[string]string{"status": "unknown"})
			})
		}})
		w := httptest.NewRecorder()
		api.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 401 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("escaped path bypass: %s %d %v", path, w.Code, w.Header())
		}
		_ = api.Close()
	}
}
