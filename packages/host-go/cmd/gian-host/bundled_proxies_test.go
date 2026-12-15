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
	if payload.Catalog.Source["state"] != "ready" {
		t.Fatalf("expected catalog.source.state=ready, got %v", payload.Catalog.Source["state"])
	}
}
