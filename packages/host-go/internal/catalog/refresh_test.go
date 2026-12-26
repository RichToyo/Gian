package catalog

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
)

func TestUnconditionalNotModifiedStopsDiscovery(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/repos/") {
			http.NotFound(w, r)
			return
		}
		if attempts.Add(1) > 2 { // Bound the fixture even with a retry loop.
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNotModified)
	}))
	defer srv.Close()
	m := NewManager(ManagerOptions{DataDir: t.TempDir(), AnonymousAPIBaseURL: srv.URL, AnonymousDownloadBaseURL: srv.URL})
	_, err := m.SyncFromAnonymousGitHub(t.Context())
	if !errors.Is(err, ErrNetworkUnavailable) || attempts.Load() != 1 {
		t.Fatalf("unconditional metadata requests = %d, error = %v", attempts.Load(), err)
	}
}

func TestNotModifiedReturnsLatestCommittedIndex(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key := "refresh-test"
	verifier := NewVerifier(WithTrustedKeys(map[string]ed25519.PublicKey{key: pub}))
	oldSig, oldAssets, oldFiles := buildSignedCatalogBundle(t, priv, key, 5, "")
	sig, assets, files := buildSignedCatalogBundle(t, priv, key, 6, "")
	for _, mode := range []string{"anonymous", "broker"} {
		t.Run(mode, func(t *testing.T) {
			m := NewManager(ManagerOptions{DataDir: t.TempDir(), Verifier: verifier})
			if _, err := m.VerifyAndApplyCatalogWithETag(oldSig, oldAssets, oldFiles, "old"); err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if mode == "broker" {
					var req desktop.GitHubReleaseRequest
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						t.Error(err)
					}
					if req.Operation != "latest-catalog" {
						http.NotFound(w, r)
						return
					}
				} else if !strings.HasPrefix(r.URL.Path, "/repos/") {
					http.NotFound(w, r)
					return
				}
				// A second refresh finishes while the first request is in flight.
				if _, err := m.VerifyAndApplyCatalogWithETag(sig, assets, files, "new"); err != nil {
					t.Error(err)
				}
				w.WriteHeader(http.StatusNotModified)
			}))
			syncIndex := m.SyncFromAnonymousGitHub
			if mode == "broker" {
				dir, err := os.MkdirTemp("", "gh-")
				if err != nil {
					t.Fatal(err)
				}
				defer os.RemoveAll(dir)
				path := filepath.Join(dir, "gh.sock")
				ln, err := net.Listen("unix", path)
				if err != nil {
					t.Fatal(err)
				}
				_ = srv.Listener.Close()
				srv.Listener = ln
				m.githubBroker = desktop.NewGitHubBrokerClient(path)
				syncIndex = m.SyncFromGitHubBroker
			}
			srv.Start()
			defer srv.Close()
			m.anonymousAPIBaseURL, m.anonymousDownloadBaseURL = srv.URL, srv.URL
			idx, err := syncIndex(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if idx.Sequence != 6 {
				t.Fatalf("304 returned sequence %d after committing 6", idx.Sequence)
			}
		})
	}
}

func TestWatermarkRejectsTrailingJSON(t *testing.T) {
	for _, name := range []string{"watermark.json", "current.json"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			m := NewManager(ManagerOptions{DataDir: dir})
			raw, err := json.Marshal(CatalogPointerState{SourceID: OfficialSourceID, Sequence: 5, UpdatedAt: "2026-12-01T00:00:00Z"})
			if err != nil {
				t.Fatal(err)
			}
			if err := atomicWriteFile(filepath.Join(dir, "catalog", name), append(raw, '{'), 0o600); err != nil {
				t.Fatal(err)
			}
			if seq, err := m.LoadWatermark(); !errors.Is(err, ErrInvalidCatalogBundle) {
				t.Fatalf("corrupt metadata yielded sequence %d, error %v", seq, err)
			}
		})
	}
}
