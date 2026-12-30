package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestBundledProxiesDiscoveredUnderManagedPlugins(t *testing.T) {
	dir := t.TempDir()
	binaries := []string{
		"antigravity-proxy",
		"cc-proxy",
		"codex-proxy",
		"dsh-proxy",
		"grok-proxy",
		"kimi-proxy",
		"zcode-proxy",
	}
	for _, name := range binaries {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	dataDir := t.TempDir()
	cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
		switch k {
		case config.EnvDataDir:
			return dataDir, true
		case config.EnvManagedPlugins:
			return "1", true
		case config.EnvBundledProxiesDir:
			return dir, true
		default:
			return "", false
		}
	})
	if err != nil {
		t.Fatalf("LoadFromEnv: %v", err)
	}
	if !cfg.ManagedPlugins {
		t.Fatalf("expected ManagedPlugins=true")
	}

	ctx := context.Background()
	store, err := sqlite.Open(ctx, sqlite.Options{Path: cfg.DBPath()})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer store.Close()

	evBus := bus.New()
	defer evBus.Close()
	wsHub := ws.NewHub(ws.HubOptions{})
	defer wsHub.Close(ctx)

	m2, err := newM2Runtime(ctx, cfg, store, evBus, wsHub, nil, nil)
	if err != nil {
		t.Fatalf("newM2Runtime: %v", err)
	}
	defer m2.Close(ctx)

	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:                cfg,
		Store:                 store,
		Bus:                   evBus,
		WSHub:                 wsHub,
		RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
	})
	defer srv.Close()

	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/proxies status=%d body=%s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Proxies []map[string]any `json:"proxies"`
		Catalog struct {
			Source map[string]any   `json:"source"`
			Items  []map[string]any `json:"items"`
		} `json:"catalog"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode /api/proxies: %v", err)
	}
	if len(payload.Proxies) != 7 {
		t.Fatalf("expected 7 bundled proxies in proxies list, got %d", len(payload.Proxies))
	}
	if len(payload.Catalog.Items) != 7 {
		t.Fatalf("expected 7 bundled proxies in catalog.items, got %d", len(payload.Catalog.Items))
	}
	for _, item := range payload.Catalog.Items {
		installation := item["installation"].(map[string]any)
		if item["status"] != "installed" || installation["bundled"] != true || installation["source"] != "gian-official" || installation["installedVersion"] == nil {
			t.Fatalf("expected offline bundled proxy: %+v", item)
		}
	}
	if payload.Catalog.Source["state"] != "ready" {
		t.Fatalf("expected catalog.source.state=ready, got %v", payload.Catalog.Source["state"])
	}
}

func TestEmptyBundledDirStartupAndUserLocalProxies(t *testing.T) {
	ctx := context.Background()

	t.Setenv("GIAN_CATALOG_AUTO_SYNC", "0")
	checkStartup := func(t *testing.T, bundledDir string) {
		t.Helper()
		dataDir := t.TempDir()
		cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
			switch k {
			case config.EnvDataDir:
				return dataDir, true
			case config.EnvManagedPlugins:
				return "1", true
			case config.EnvBundledProxiesDir:
				return bundledDir, true
			default:
				return "", false
			}
		})
		if err != nil {
			t.Fatalf("LoadFromEnv: %v", err)
		}
		store, err := sqlite.Open(ctx, sqlite.Options{Path: cfg.DBPath()})
		if err != nil {
			t.Fatalf("sqlite.Open: %v", err)
		}
		defer store.Close()

		evBus := bus.New()
		defer evBus.Close()
		wsHub := ws.NewHub(ws.HubOptions{})
		defer wsHub.Close(ctx)

		var warnings bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&warnings, &slog.HandlerOptions{Level: slog.LevelWarn}))
		m2, err := newM2Runtime(ctx, cfg, store, evBus, wsHub, nil, logger)
		if err != nil {
			t.Fatal(err)
		}
		defer m2.Close(ctx)

		srv := httpapi.NewHandler(httpapi.ServerDeps{
			Config:                cfg,
			Store:                 store,
			Bus:                   evBus,
			WSHub:                 wsHub,
			RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
		})
		defer srv.Close()

		health := httptest.NewRecorder()
		srv.ServeHTTP(health, httptest.NewRequest(http.MethodGet, "/health", nil))
		var result struct{ OK bool }
		if health.Code != http.StatusOK || json.Unmarshal(health.Body.Bytes(), &result) != nil || !result.OK || warnings.Len() != 0 {
			t.Fatalf("startup: health=%s warnings=%s", health.Body, &warnings)
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/proxies status=%d body=%s", rec.Code, rec.Body.String())
		}
		var payload struct {
			Proxies []map[string]any `json:"proxies"`
			Catalog struct {
				Source map[string]any   `json:"source"`
				Items  []map[string]any `json:"items"`
			} `json:"catalog"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode /api/proxies: %v", err)
		}
		if len(payload.Proxies) != 0 || len(payload.Catalog.Items) != 0 {
			t.Fatalf("expected 0 proxies when none bundled or installed, got proxies=%d items=%d", len(payload.Proxies), len(payload.Catalog.Items))
		}
		if payload.Catalog.Source["state"] != "empty" {
			t.Fatalf("expected catalog.source.state=empty, got %v", payload.Catalog.Source["state"])
		}

		start := httptest.NewRecorder()
		srv.ServeHTTP(start, httptest.NewRequest(http.MethodPost, "/api/sessions", strings.NewReader(`{"executor":"codex"}`)))
		var failure struct{ Code, Error string }
		if start.Code != http.StatusServiceUnavailable || json.Unmarshal(start.Body.Bytes(), &failure) != nil ||
			failure.Code != "PROXY_NOT_READY" || !strings.Contains(failure.Error, "Settings > Agents") {
			t.Fatalf("missing install guidance: %d %s", start.Code, start.Body)
		}

		// A saved session from a bundled build must get the same guidance on lazy recovery.
		saved, err := store.Sessions().Create(ctx, storage.Session{ID: "pre-upgrade", Executor: "codex"})
		if err != nil {
			t.Fatal(err)
		}
		server := httptest.NewServer(wsHub)
		defer server.Close()
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if err := conn.WriteJSON(map[string]string{"type": "auth", "token": "test"}); err != nil {
			t.Fatal(err)
		}
		if err := conn.WriteJSON(map[string]string{"type": "message:send", "session_id": saved.ID, "text": "test"}); err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		for {
			var frame ws.ErrorMessage
			if err := conn.ReadJSON(&frame); err != nil {
				t.Fatal(err)
			}
			if frame.Type == "error" {
				if frame.Code != failure.Code || frame.Message != failure.Error {
					t.Fatalf("unexpected recovery error: %+v", frame)
				}
				break
			}
		}
	}
	t.Run("missing directory", func(t *testing.T) {
		checkStartup(t, filepath.Join(t.TempDir(), "Contents", "Resources", "proxies"))
	})
	t.Run("empty directory", func(t *testing.T) {
		checkStartup(t, t.TempDir())
	})

	t.Run("discovers locally pre-installed proxies under dataDir/proxies without bundled dir", func(t *testing.T) {
		dataDir := t.TempDir()
		userProxiesDir := filepath.Join(dataDir, "proxies")
		if err := os.MkdirAll(filepath.Join(userProxiesDir, "codex"), 0o755); err != nil {
			t.Fatalf("mkdir user proxies: %v", err)
		}
		// Flat binary layout: <dataDir>/proxies/cc-proxy
		if err := os.WriteFile(filepath.Join(userProxiesDir, "cc-proxy"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write cc-proxy: %v", err)
		}
		// Subdirectory layout: <dataDir>/proxies/codex/codex-proxy
		if err := os.WriteFile(filepath.Join(userProxiesDir, "codex", "codex-proxy"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write codex-proxy: %v", err)
		}

		cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
			switch k {
			case config.EnvDataDir:
				return dataDir, true
			case config.EnvManagedPlugins:
				return "1", true
			default:
				return "", false
			}
		})
		if err != nil {
			t.Fatalf("LoadFromEnv: %v", err)
		}
		store, err := sqlite.Open(ctx, sqlite.Options{Path: cfg.DBPath()})
		if err != nil {
			t.Fatalf("sqlite.Open: %v", err)
		}
		defer store.Close()

		evBus := bus.New()
		defer evBus.Close()
		wsHub := ws.NewHub(ws.HubOptions{})
		defer wsHub.Close(ctx)

		m2, err := newM2Runtime(ctx, cfg, store, evBus, wsHub, nil, nil)
		if err != nil {
			t.Fatalf("newM2Runtime: %v", err)
		}
		defer m2.Close(ctx)

		srv := httpapi.NewHandler(httpapi.ServerDeps{
			Config:                cfg,
			Store:                 store,
			Bus:                   evBus,
			WSHub:                 wsHub,
			RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
		})
		defer srv.Close()

		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/proxies status=%d body=%s", rec.Code, rec.Body.String())
		}
		var payload struct {
			Catalog struct {
				Items []struct {
					PluginID     string `json:"pluginId"`
					Status       string `json:"status"`
					Capabilities struct {
						LaunchArgs bool `json:"launchArgs"`
					} `json:"capabilities"`
				} `json:"items"`
			} `json:"catalog"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode /api/proxies: %v", err)
		}
		if len(payload.Catalog.Items) != 2 {
			t.Fatalf("expected 2 locally pre-installed proxies (claude, codex), got %d (%s)", len(payload.Catalog.Items), rec.Body.String())
		}
		for _, item := range payload.Catalog.Items {
			if item.Status != "installed" || !item.Capabilities.LaunchArgs {
				t.Fatalf("expected status=installed and launchArgs=true for %s, got %+v", item.PluginID, item)
			}
		}
	})
}

func TestCatalogProxySurvivesRestartWithoutBundleOrCachedIndex(t *testing.T) {
	t.Setenv("GIAN_CATALOG_AUTO_SYNC", "0")
	ctx := context.Background()
	cfg := config.Config{DataDir: t.TempDir(), ManagedPlugins: true}
	store, err := sqlite.Open(ctx, sqlite.Options{Path: cfg.DBPath()})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	events := bus.New()
	defer events.Close()
	hub := ws.NewHub(ws.HubOptions{})
	defer hub.Close(ctx)

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	installSignedTestPlugin(t, cfg.DataDir, pub, priv, 1, "codex", "0.8.1", "codex-proxy")
	if err := os.RemoveAll(filepath.Join(cfg.DataDir, "catalog")); err != nil {
		t.Fatal(err)
	}
	m2, err := newM2Runtime(ctx, cfg, store, events, hub, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close(ctx)
	mux := http.NewServeMux()
	m2.Sessions.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/proxies/codex", nil))
	var detail struct {
		Status  string
		Bundled bool
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &detail) != nil || detail.Status != "installed" || detail.Bundled {
		t.Fatalf("unexpected installed proxy detail: %d %s", rec.Code, rec.Body)
	}
	agent := storage.Agent{ID: "test", PluginID: "codex", Enabled: true, RuntimeJSON: `{"kind":"custom","path":"/usr/bin/true"}`}
	status := m2.Sessions.HydrateAgent(ctx, agent)
	if !status.Ready || status.Plugin.Source == nil || *status.Plugin.Source != "github-release" {
		t.Fatalf("unexpected agent readiness: %+v", status)
	}
	spawn := makeProductionProxySpawner(cfg, store, m2.Catalog)
	spec, err := spawn(ctx, storage.Session{Executor: "codex"}, t.TempDir())
	if err != nil || !strings.HasPrefix(spec.Command, filepath.Join(cfg.DataDir, "plugins", "codex", "0.8.1")+string(os.PathSeparator)) {
		t.Fatalf("unexpected launch command %q: %v", spec.Command, err)
	}
	out, err := exec.CommandContext(ctx, spec.Command, spec.Args...).Output()
	if err != nil || string(out) != "ok\n" {
		t.Fatalf("launch installed proxy: %q %v", out, err)
	}
}
