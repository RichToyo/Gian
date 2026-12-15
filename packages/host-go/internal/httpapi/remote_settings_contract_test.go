package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

func TestP1R2_BUG02_RemoteSettingsSnapshotContract(t *testing.T) {
	handler := NewHandler(ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			DataDir:        t.TempDir(),
			ReleaseVersion: "0.8.0",
			InstanceID:     "test-remote-settings",
		},
	})
	t.Cleanup(func() { _ = handler.Close() })

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/remote/settings", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/remote/settings status=%d body=%s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expected Cache-Control=no-store, got %q", cc)
	}

	var snap map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if enrolled, ok := snap["enrolled"].(bool); !ok || enrolled {
		t.Fatalf("expected enrolled=false, got %#v", snap["enrolled"])
	}
	if conn, ok := snap["connection"].(string); !ok || (conn != "offline" && conn != "disconnected") {
		t.Fatalf("expected valid connection state, got %#v", snap["connection"])
	}
	if _, hasPairing := snap["pairing"]; !hasPairing {
		t.Fatalf("snapshot missing required pairing key: %#v", snap)
	}
	if _, ok := snap["devices"].([]any); !ok {
		t.Fatalf("snapshot devices must be an array, got %#v", snap["devices"])
	}
	if _, ok := snap["pending_pairings"].([]any); !ok {
		t.Fatalf("snapshot pending_pairings must be an array, got %#v", snap["pending_pairings"])
	}
}
