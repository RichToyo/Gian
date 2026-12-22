package session

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestHostE2E06_CatalogRollbackAndGitHubRateLimitStatusMapping(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()

	// 1. POST /api/proxies/codex/rollback when no active.json / prior generation exists -> 409 Conflict.
	t.Run("rollback without prior generation returns 409 ROLLBACK_UNAVAILABLE", func(t *testing.T) {
		catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: t.TempDir()})
		mgr, err := NewManager(ctx, ManagerOptions{
			DB:      db,
			Bus:     evBus,
			Catalog: catMgr,
			DataDir: dataDir,
		})
		if err != nil {
			t.Fatalf("new session manager: %v", err)
		}
		defer mgr.Close(ctx)
		mux := http.NewServeMux()
		mgr.RegisterRoutes(mux)

		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/proxies/codex/rollback", nil))
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected HTTP 409 Conflict on rollback without prior generation, got %d body=%s", rec.Code, rec.Body.String())
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal error payload: %v", err)
		}
		if body["code"] != "ROLLBACK_UNAVAILABLE" || body["error"] == "" {
			t.Fatalf("expected structured ROLLBACK_UNAVAILABLE payload, got %+v", body)
		}
	})

	// 2. POST /api/proxies/sync when GitHub broker returns 403 rate-limit or 429 -> 429 UPSTREAM_RATE_LIMITED.
	for _, tc := range []struct {
		name       string
		statusCode int
		respBody   string
		forbidden  bool
	}{
		{
			name:       "ordinary github 403 remains forbidden",
			statusCode: http.StatusForbidden,
			respBody:   `{"message":"Access denied"}`,
			forbidden:  true,
		},
		{
			name:       "github 403 rate limit maps to 429",
			statusCode: http.StatusForbidden,
			respBody:   `{"code":"Forbidden","message":"API rate limit exceeded"}`,
		},
		{
			name:       "github 429 too many requests maps to 429",
			statusCode: http.StatusTooManyRequests,
			respBody:   `{"code":"TooManyRequests","message":"secondary rate limit exceeded"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sockPath := filepath.Join("/tmp", fmt.Sprintf("gh-rl-%s.sock", uuid.NewString()[:8]))
			t.Cleanup(func() { _ = os.Remove(sockPath) })

			ln, err := net.Listen("unix", sockPath)
			if err != nil {
				t.Fatalf("listen unix: %v", err)
			}
			srv := &http.Server{
				Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.statusCode)
					_, _ = w.Write([]byte(tc.respBody))
				}),
			}
			go func() { _ = srv.Serve(ln) }()
			t.Cleanup(func() { _ = srv.Close() })

			catMgr := catalog.NewManager(catalog.ManagerOptions{
				DataDir:      t.TempDir(),
				GitHubBroker: desktop.NewGitHubBrokerClient(sockPath),
			})
			mgr, err := NewManager(ctx, ManagerOptions{
				DB:      db,
				Bus:     evBus,
				Catalog: catMgr,
				DataDir: dataDir,
			})
			if err != nil {
				t.Fatalf("new session manager: %v", err)
			}
			defer mgr.Close(ctx)
			mux := http.NewServeMux()
			mgr.RegisterRoutes(mux)

			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/proxies/sync", nil))
			status, code := http.StatusTooManyRequests, "UPSTREAM_RATE_LIMITED"
			if tc.forbidden {
				status, code = http.StatusForbidden, "UPSTREAM_FORBIDDEN"
			}
			if rec.Code != status {
				t.Fatalf("%s: expected HTTP %d, got %d body=%s", tc.name, status, rec.Code, rec.Body.String())
			}
			var body map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal error payload: %v", err)
			}
			if body["code"] != code || body["error"] == "" {
				t.Fatalf("%s: expected structured %s payload, got %+v", tc.name, code, body)
			}
		})
	}
}
