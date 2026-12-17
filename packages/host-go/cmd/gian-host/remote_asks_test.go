package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestRemoteAskRuntime_ResolvesRemoteIDAndSyncsLifecycle(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: tmpDir + "/asks.db"})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer func() { _ = db.Close() }()

	var mu sync.Mutex
	var published []im.PublishRemoteAsk
	var acked []im.AckRemoteAsk
	var cancelled []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(im.WireEnrollResponse{
				DeviceID: "dev_ask",
				MemberID: "mem_owner_ask",
				Member:   im.WireMember{ID: "mem_owner_ask", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bot": im.WireMember{ID: "mem_bot_remote_ask", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "pubbot", DisplayName: "Pub Bot"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/asks":
			var req im.PublishRemoteAsk
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Errorf("decode publish ask: %v", err)
			}
			mu.Lock()
			published = append(published, req)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ask":{"id":"` + req.AskID + `","status":"pending"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/asks/ask_pub_1/ack":
			var req im.AckRemoteAsk
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Errorf("decode ack ask: %v", err)
			}
			mu.Lock()
			acked = append(acked, req)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ask":{"id":"ask_pub_1","status":"answered"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/asks/ask_pub_2/cancel":
			mu.Lock()
			cancelled = append(cancelled, "ask_pub_2")
			mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not supported"}}`))
		default:
			_, _ = w.Write([]byte(`{"members":[],"conversations":[],"events":[],"has_more":false,"next_seq":0,"latest_seq":0}`))
		}
	}))
	defer srv.Close()

	imStore, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	imSvc, err := im.NewService(ctx, im.ServiceOptions{Store: imStore, KeyStore: im.NewMemoryKeyStore()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer imSvc.Close()

	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, created_at, updated_at) VALUES
			('unpub-bot', 'Unpub Bot', ?, ?),
			('pub-bot', 'Pub Bot', ?, ?)
	`, now, now, now, now); err != nil {
		t.Fatalf("insert pa_bots: %v", err)
	}
	if _, err := imSvc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := imSvc.RegisterLocalBot(ctx, "unpub-bot", "unpubbot", "Unpub Bot"); err != nil {
		t.Fatalf("RegisterLocalBot unpub: %v", err)
	}
	if _, err := imSvc.RegisterLocalBot(ctx, "pub-bot", "pubbot", "Pub Bot"); err != nil {
		t.Fatalf("RegisterLocalBot pub: %v", err)
	}
	if _, err := imSvc.PublishBots(ctx, []string{"pub-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Seed pa_asks row for local answer lookup.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_asks (id, bot_id, question, status, answer, answered_at, created_at)
		VALUES ('ask_pub_1', 'pub-bot', 'Proceed?', 'answered', 'Yes please', ?, ?)
	`, now, now); err != nil {
		t.Fatalf("insert pa_ask: %v", err)
	}

	rt := newRemoteAskRuntime(nil, imSvc, db, slog.Default())

	// 1. Unpublished bot -> skipped cleanly (0 published).
	rt.handleLifecycle(ctx, pa.AskLifecycleEvent{
		Action:  "created",
		BotID:   "unpub-bot",
		AskID:   "ask_unpub_1",
		Request: pa.AskRequest{Question: "Secret?"},
	})
	// 2. Published bot created -> uses source.RemoteID, NOT bot_pub-bot.
	rt.handleLifecycle(ctx, pa.AskLifecycleEvent{
		Action:  "created",
		BotID:   "pub-bot",
		AskID:   "ask_pub_1",
		Request: pa.AskRequest{Question: "Proceed?", Options: []string{"Yes", "No"}},
	})
	// 3. Published bot answered -> sends ack with answer_text.
	rt.handleLifecycle(ctx, pa.AskLifecycleEvent{
		Action: "answered",
		BotID:  "pub-bot",
		AskID:  "ask_pub_1",
	})
	// 4. Published bot cancelled -> sends cancel (404 ignored).
	rt.handleLifecycle(ctx, pa.AskLifecycleEvent{
		Action: "cancelled",
		BotID:  "pub-bot",
		AskID:  "ask_pub_2",
	})

	mu.Lock()
	defer mu.Unlock()
	if len(published) != 1 {
		t.Fatalf("expected 1 published ask (unpublished skipped), got %d", len(published))
	}
	if published[0].SourceMemberID != "mem_bot_remote_ask" {
		t.Fatalf("expected SourceMemberID=mem_bot_remote_ask, got %q", published[0].SourceMemberID)
	}
	if len(acked) != 1 || acked[0].Status != "answered" || acked[0].AnswerText == nil || *acked[0].AnswerText != "Yes please" {
		t.Fatalf("unexpected ack payload: %+v", acked)
	}
	if len(cancelled) != 1 || cancelled[0] != "ask_pub_2" {
		t.Fatalf("expected cancel for ask_pub_2, got %+v", cancelled)
	}
}
