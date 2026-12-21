package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestHostLocalSlackBridgeWiringAndRoutes(t *testing.T) {
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	dir := t.TempDir()

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer func() { _ = db.Close() }()

	cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
		switch k {
		case config.EnvDataDir:
			return dir, true
		case config.EnvPort:
			return "8993", true
		default:
			return "", false
		}
	})
	if err != nil {
		t.Fatalf("LoadFromEnv: %v", err)
	}

	evBus := bus.New()
	defer evBus.Close()
	rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, nil, nil, nil, logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	if rt.SlackBridge == nil {
		t.Fatalf("expected embedded SlackBridge initialized when IMV2 is enabled")
	}

	// Register a local bot so manifest + status reflect it directly.
	rt.IMV2.RegisterLocalBot(imv2.LocalBot{
		ID:          "host-bot-1",
		MemberID:    "bot_host-bot-1",
		Handle:      "host-helper",
		DisplayName: "Host Helper",
	})

	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:                cfg,
		Store:                 db,
		Bus:                   evBus,
		Logger:                logger,
		ExpectedOrigin:        cfg.DesktopOrigin(),
		RegisterIMRoutes:      rt.RegisterIMRoutes,
		RegisterExtraRoutes:   rt.RegisterExtraRoutes,
		SlackBridgeCapability: rt.SlackBridgeCapability(),
	})
	defer func() { _ = srv.Close() }()

	// 0. GET /health and GET /api/capabilities advertise features.slackBridge: true.
	hReq := httptest.NewRequest(http.MethodGet, cfg.DesktopOrigin()+"/health", nil)
	hReq.Host = cfg.ListenAddr()
	hReq.Header.Set("Origin", cfg.DesktopOrigin())
	hRec := httptest.NewRecorder()
	srv.ServeHTTP(hRec, hReq)
	if hRec.Code != http.StatusOK {
		t.Fatalf("GET /health: %d %s", hRec.Code, hRec.Body.String())
	}
	var health httpapi.HealthPayload
	if err := json.Unmarshal(hRec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode /health: %v", err)
	}
	if !health.Features.SlackBridge || !health.Features.SlackBridgeStatus.Available || health.Features.SlackBridgeStatus.Reason != "" {
		t.Fatalf("expected features.slackBridge=true on /health, got %+v", health.Features)
	}

	capReq := httptest.NewRequest(http.MethodGet, cfg.DesktopOrigin()+"/api/capabilities", nil)
	capReq.Host = cfg.ListenAddr()
	capReq.Header.Set("Origin", cfg.DesktopOrigin())
	capRec := httptest.NewRecorder()
	srv.ServeHTTP(capRec, capReq)
	if capRec.Code != http.StatusOK {
		t.Fatalf("GET /api/capabilities: %d %s", capRec.Code, capRec.Body.String())
	}
	var caps httpapi.CapabilitiesPayload
	if err := json.Unmarshal(capRec.Body.Bytes(), &caps); err != nil {
		t.Fatalf("decode /api/capabilities: %v", err)
	}
	if !caps.Features.SlackBridge || !caps.Features.SlackBridgeStatus.Available {
		t.Fatalf("expected features.slackBridge=true on /api/capabilities, got %+v", caps.Features)
	}

	// 1. GET /api/slack-bridge/status returns disabled-by-default status with local bot listed.
	req := httptest.NewRequest(http.MethodGet, cfg.DesktopOrigin()+"/api/slack-bridge/status", nil)
	req.Host = cfg.ListenAddr()
	req.Header.Set("Origin", cfg.DesktopOrigin())
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/slack-bridge/status: %d %s", rec.Code, rec.Body.String())
	}
	var st slackbridge.BridgeStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled || st.Running {
		t.Fatalf("expected SlackBridge disabled/stopped by default: %+v", st)
	}
	foundBot := false
	for _, b := range st.Bots {
		if b.BotID == "host-bot-1" && b.DisplayName == "Host Helper" && b.ConnectionState == slackbridge.ConnStateUnconfigured {
			foundBot = true
		}
	}
	if !foundBot {
		t.Fatalf("expected host-bot-1 in status bots, got %+v", st.Bots)
	}

	// 2. GET /api/slack-bridge/manifest/host-bot-1 returns a valid Socket Mode + AI Assistant manifest.
	mReq := httptest.NewRequest(http.MethodGet, cfg.DesktopOrigin()+"/api/slack-bridge/manifest/host-bot-1", nil)
	mReq.Host = cfg.ListenAddr()
	mReq.Header.Set("Origin", cfg.DesktopOrigin())
	mRec := httptest.NewRecorder()
	srv.ServeHTTP(mRec, mReq)
	if mRec.Code != http.StatusOK {
		t.Fatalf("GET /api/slack-bridge/manifest/host-bot-1: %d %s", mRec.Code, mRec.Body.String())
	}
	var mResp slackbridge.ManifestResponse
	if err := json.Unmarshal(mRec.Body.Bytes(), &mResp); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if mResp.BotID != "host-bot-1" || !mResp.Manifest.Settings.SocketModeEnabled {
		t.Fatalf("unexpected manifest response: %+v", mResp)
	}

	// 3. PUT /api/slack-bridge/config updates non-secret config cleanly without touching Keychain.
	cfgPayload, _ := json.Marshal(map[string]any{
		"ownerSlackUserId": "U_TEST_HOST",
		"thinkingEmoji":    "hourglass_flowing_sand",
	})
	cReq := httptest.NewRequest(http.MethodPut, cfg.DesktopOrigin()+"/api/slack-bridge/config", bytes.NewReader(cfgPayload))
	cReq.Host = cfg.ListenAddr()
	cReq.Header.Set("Origin", cfg.DesktopOrigin())
	cReq.Header.Set("Content-Type", "application/json")
	cRec := httptest.NewRecorder()
	srv.ServeHTTP(cRec, cReq)
	if cRec.Code != http.StatusOK {
		t.Fatalf("PUT /api/slack-bridge/config: %d %s", cRec.Code, cRec.Body.String())
	}
	var updated slackbridge.BridgeStatus
	_ = json.Unmarshal(cRec.Body.Bytes(), &updated)
	if updated.OwnerSlackUserID != "U_TEST_HOST" || updated.ThinkingEmoji != "hourglass_flowing_sand" {
		t.Fatalf("unexpected updated config: %+v", updated)
	}
}
