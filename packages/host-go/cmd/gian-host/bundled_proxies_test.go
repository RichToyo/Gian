package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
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
	if len(payload.Proxies) != 6 {
		t.Fatalf("expected 6 bundled proxies in proxies list, got %d", len(payload.Proxies))
	}
	if len(payload.Catalog.Items) != 6 {
		t.Fatalf("expected 6 bundled proxies in catalog.items, got %d", len(payload.Catalog.Items))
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

	t.Run("starts cleanly when bundled proxies dir is absent or empty", func(t *testing.T) {
		dataDir := t.TempDir()
		absentBundledDir := filepath.Join(t.TempDir(), "nonexistent-proxies")
		cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
			switch k {
			case config.EnvDataDir:
				return dataDir, true
			case config.EnvManagedPlugins:
				return "1", true
			case config.EnvBundledProxiesDir:
				return absentBundledDir, true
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
			t.Fatalf("newM2Runtime with absent bundled dir must not fail: %v", err)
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
		if len(payload.Proxies) != 0 || len(payload.Catalog.Items) != 0 {
			t.Fatalf("expected 0 proxies when none bundled or installed, got proxies=%d items=%d", len(payload.Proxies), len(payload.Catalog.Items))
		}
		if payload.Catalog.Source["state"] != "empty" {
			t.Fatalf("expected catalog.source.state=empty, got %v", payload.Catalog.Source["state"])
		}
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
