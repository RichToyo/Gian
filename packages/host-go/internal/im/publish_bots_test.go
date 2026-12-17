package im_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func newTestPublishServer(t *testing.T, enrollCode string, onOnboard func(w http.ResponseWriter, r *http.Request, req im.WireOnboardBotRequest, idempKey string) bool) *mockGianIMServer {
	t.Helper()
	base := newMockGianIMServer(t, enrollCode)
	baseURL := base.server.URL
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/bots" && onOnboard != nil {
			var req im.WireOnboardBotRequest
			var bodyBuf strings.Builder
			if r.Body != nil {
				var raw json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&raw); err == nil {
					bodyBuf.Write(raw)
					_ = json.Unmarshal(raw, &req)
				}
			}
			idempKey := r.Header.Get("Idempotency-Key")
			if onOnboard(w, r, req, idempKey) {
				return
			}
			fwdReq, err := http.NewRequestWithContext(r.Context(), r.Method, baseURL+r.URL.RequestURI(), strings.NewReader(bodyBuf.String()))
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			fwdReq.Header = r.Header.Clone()
			resp, err := http.DefaultClient.Do(fwdReq)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			defer resp.Body.Close()
			for k, vals := range resp.Header {
				for _, v := range vals {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(resp.StatusCode)
			var out any
			_ = json.NewDecoder(resp.Body).Decode(&out)
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		fwdReq, err := http.NewRequestWithContext(r.Context(), r.Method, baseURL+r.URL.RequestURI(), r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		fwdReq.Header = r.Header.Clone()
		resp, err := http.DefaultClient.Do(fwdReq)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		if resp.StatusCode != http.StatusNoContent {
			var out any
			if err := json.NewDecoder(resp.Body).Decode(&out); err == nil {
				_ = json.NewEncoder(w).Encode(out)
			}
		}
	}))
	t.Cleanup(proxy.Close)
	base.server = proxy
	return base
}

func newPublishTestService(t *testing.T) (*im.Service, *im.Store) {
	t.Helper()
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		OutboxBaseDelay: 10 * time.Millisecond,
		OutboxMaxDelay:  40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	t.Cleanup(func() { svc.Close() })
	return svc, store
}

func TestPublishBots_UnenrollEnrollAndHandleCollisionRetry(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	takenOnServer := map[string]bool{}
	seenKeys := map[string]string{}
	attemptedHandles := []string{}

	writeConflict := func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]string{
				"code":    string(im.CodeHandleAlreadyTaken),
				"message": "Bot handle is already taken.",
			},
		})
	}

	onOnboard := func(w http.ResponseWriter, r *http.Request, req im.WireOnboardBotRequest, idempKey string) bool {
		mu.Lock()
		defer mu.Unlock()
		attemptedHandles = append(attemptedHandles, req.Handle)
		if prevHandle, exists := seenKeys[idempKey]; exists && prevHandle != req.Handle {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]string{
					"code":    string(im.CodeIdempotencyConflict),
					"message": "Idempotency key reused with different payload.",
				},
			})
			return true
		}
		seenKeys[idempKey] = req.Handle
		if takenOnServer[req.Handle] {
			writeConflict(w)
			return true
		}
		takenOnServer[req.Handle] = true
		return false
	}

	srv1 := newTestPublishServer(t, "ENR-PUB-1", onOnboard)
	srv2 := newTestPublishServer(t, "ENR-PUB-2", onOnboard)
	svc, store := newPublishTestService(t)

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv1.server.URL, EnrollmentCode: "ENR-PUB-1", DeviceLabel: "Mac-1",
	}); err != nil {
		t.Fatalf("Enroll srv1: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "0b80624e-7da3-4583-b988-ff53a8cc4633", "giandev-developer", "Giandev Developer"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"0b80624e-7da3-4583-b988-ff53a8cc4633"}, true); err != nil {
		t.Fatalf("PublishBots srv1: %v", err)
	}

	// Unenroll and re-enroll on srv2 where "giandev-developer" is already taken (e.g. offboarded row).
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv2.server.URL, EnrollmentCode: "ENR-PUB-2", DeviceLabel: "Mac-2",
	}); err != nil {
		t.Fatalf("Enroll srv2: %v", err)
	}

	mu.Lock()
	attemptedHandles = nil
	takenOnServer["giandev-developer"] = true
	mu.Unlock()

	res, err := svc.PublishBots(ctx, []string{"0b80624e-7da3-4583-b988-ff53a8cc4633"}, true)
	if err != nil {
		t.Fatalf("PublishBots after Unenroll->Enroll failed (must not return IM_BUSY): %v", err)
	}
	if len(res.Bots) != 1 || res.Bots[0].SyncState != im.BotSyncActive {
		t.Fatalf("expected active bot after retry, got %+v", res.Bots)
	}
	if res.Bots[0].Handle == "giandev-developer" || !strings.HasPrefix(res.Bots[0].Handle, "giandev-developer-") {
		t.Fatalf("expected disambiguated handle, got %q", res.Bots[0].Handle)
	}
	if err := im.ValidateHandle(res.Bots[0].Handle); err != nil {
		t.Fatalf("disambiguated handle invalid: %v", err)
	}
	// Verify persisted handle updated on im_members and survives re-registration.
	m, err := store.GetMember(ctx, "bot_0b80624e-7da3-4583-b988-ff53a8cc4633")
	if err != nil || m == nil || m.Handle != res.Bots[0].Handle {
		t.Fatalf("expected im_members handle %q, got %+v err=%v", res.Bots[0].Handle, m, err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "0b80624e-7da3-4583-b988-ff53a8cc4633", "giandev-developer", "Giandev Developer"); err != nil {
		t.Fatalf("re-RegisterLocalBot: %v", err)
	}
	m2, _ := store.GetMember(ctx, "bot_0b80624e-7da3-4583-b988-ff53a8cc4633")
	if m2 == nil || m2.Handle != res.Bots[0].Handle {
		t.Fatalf("re-RegisterLocalBot overwrote published handle: got %+v want %q", m2, res.Bots[0].Handle)
	}
}

func TestPublishBots_ConcurrentPublishRejectedWithBusy(t *testing.T) {
	ctx := context.Background()
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := newTestPublishServer(t, "ENR-CONC", func(w http.ResponseWriter, r *http.Request, req im.WireOnboardBotRequest, idempKey string) bool {
		if req.Handle == "first-bot" {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
		}
		return false
	})
	svc, _ := newPublishTestService(t)
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-CONC", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	_, _ = svc.RegisterLocalBot(ctx, "bot-1", "first-bot", "First Bot")
	_, _ = svc.RegisterLocalBot(ctx, "bot-2", "second-bot", "Second Bot")

	firstDone := make(chan error, 1)
	go func() {
		_, err := svc.PublishBots(ctx, []string{"bot-1"}, true)
		firstDone <- err
	}()
	<-entered

	_, secondErr := svc.PublishBots(ctx, []string{"bot-2"}, true)
	var he *im.HostError
	if !errors.As(secondErr, &he) || he.Code != im.HostErrBusy {
		close(release)
		t.Fatalf("expected HostErrBusy for concurrent PublishBots, got %v", secondErr)
	}
	close(release)
	if err := <-firstDone; err != nil {
		t.Fatalf("first PublishBots failed: %v", err)
	}
	// After the first completes, the second succeeds cleanly.
	if _, err := svc.PublishBots(ctx, []string{"bot-2"}, true); err != nil {
		t.Fatalf("subsequent PublishBots failed: %v", err)
	}
}

func TestPublishBots_NonASCIIAndDuplicateHandles(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	seenHandles := map[string]bool{}
	sentHandles := []string{}

	srv := newTestPublishServer(t, "ENR-HANDLES", func(w http.ResponseWriter, r *http.Request, req im.WireOnboardBotRequest, idempKey string) bool {
		mu.Lock()
		defer mu.Unlock()
		sentHandles = append(sentHandles, req.Handle)
		if seenHandles[req.Handle] {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]string{
					"code":    string(im.CodeHandleAlreadyTaken),
					"message": "Bot handle is already taken.",
				},
			})
			return true
		}
		seenHandles[req.Handle] = true
		return false
	})
	// Pre-seed an offboarded remote member on the server matching "push".
	srv.mu.Lock()
	srv.members["mem_offboarded_push"] = im.WireMember{
		ID:          "mem_offboarded_push",
		Kind:        im.MemberKindBot,
		Handle:      "push",
		DisplayName: "Old Push",
		Status:      im.MemberStatusOffboarded,
		CreatedAt:   im.NowTimestamp(),
		UpdatedAt:   im.NowTimestamp(),
	}
	srv.mu.Unlock()
	seenHandles["push"] = true

	svc, _ := newPublishTestService(t)
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-HANDLES", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Register bots whose names contain no ASCII alphanumerics (Han-free) plus two "Push" collisions.
	h1 := im.SanitizeBotHandle("---", "173f29f7-5a2c-435b-918b-58ef00000001")
	h2 := im.SanitizeBotHandle("!!!", "d956165c-61e5-424a-b979-435300000002")
	h3 := im.SanitizeBotHandle("αβγ", "a1b2c3d4-1111-2222-3333-444455556666")
	h4 := im.SanitizeBotHandle("Push ---", "243a324b-0140-4000-8000-000000000003")
	h5 := im.SanitizeBotHandle("Push !!!", "243a9999-0140-4000-8000-000000000004")

	for _, h := range []string{h1, h2, h3, h4, h5} {
		if h == "bot" || im.ValidateHandle(h) != nil || len(h) > 32 {
			t.Fatalf("invalid sanitized handle %q", h)
		}
	}
	if h1 == h2 || h1 == h3 || h2 == h3 {
		t.Fatalf("expected distinct sanitized handles, got %q %q %q", h1, h2, h3)
	}

	ids := []string{
		"173f29f7-5a2c-435b-918b-58ef00000001",
		"d956165c-61e5-424a-b979-435300000002",
		"a1b2c3d4-1111-2222-3333-444455556666",
		"243a324b-0140-4000-8000-000000000003",
		"243a9999-0140-4000-8000-000000000004",
	}
	_, _ = svc.RegisterLocalBot(ctx, ids[0], h1, "---")
	_, _ = svc.RegisterLocalBot(ctx, ids[1], "bot", "!!!") // bare "bot" must also be disambiguated
	_, _ = svc.RegisterLocalBot(ctx, ids[2], "", "αβγ")    // empty handle must also be disambiguated
	_, _ = svc.RegisterLocalBot(ctx, ids[3], h4, "Push ---")
	_, _ = svc.RegisterLocalBot(ctx, ids[4], h5, "Push !!!")

	// ListBots must return distinct, valid handles pre-disambiguated against offboarded "push".
	listed, err := svc.ListBots(ctx)
	if err != nil {
		t.Fatalf("ListBots: %v", err)
	}
	listedByID := map[string]string{}
	listedSet := map[string]bool{}
	for _, b := range listed.Bots {
		if b.Handle == "" || b.Handle == "bot" || b.Handle == "push" {
			t.Fatalf("unexpected pre-computed handle for %s: %q", b.LocalBotID, b.Handle)
		}
		if listedSet[b.Handle] {
			t.Fatalf("duplicate handle in ListBots: %q", b.Handle)
		}
		listedSet[b.Handle] = true
		listedByID[b.LocalBotID] = b.Handle
	}

	// Publish all 5 bots in one batch; none should hit HANDLE_ALREADY_TAKEN!
	res, err := svc.PublishBots(ctx, ids, true)
	if err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	if len(sentHandles) != len(ids) {
		t.Fatalf("expected %d onboard calls with zero 409 retries, got %d (%v)", len(ids), len(sentHandles), sentHandles)
	}
	for _, b := range res.Bots {
		if b.SyncState != im.BotSyncActive {
			t.Fatalf("expected %s active, got %+v", b.LocalBotID, b)
		}
		if b.Handle != listedByID[b.LocalBotID] {
			t.Fatalf("published handle %q != ListBots handle %q for %s", b.Handle, listedByID[b.LocalBotID], b.LocalBotID)
		}
	}
}

func TestPublishBots_ExhaustedHandleConflictStaysUnpublished(t *testing.T) {
	ctx := context.Background()
	srv := newTestPublishServer(t, "ENR-EXHAUST", func(w http.ResponseWriter, r *http.Request, req im.WireOnboardBotRequest, idempKey string) bool {
		if strings.HasPrefix(req.Handle, "taken") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]string{
					"code":    string(im.CodeHandleAlreadyTaken),
					"message": "Bot handle is already taken.",
				},
			})
			return true
		}
		return false
	})
	svc, _ := newPublishTestService(t)
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-EXHAUST", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	_, _ = svc.RegisterLocalBot(ctx, "bot-a", "taken", "Taken Bot")
	_, _ = svc.RegisterLocalBot(ctx, "bot-b", "good-bot", "Good Bot")

	res, err := svc.PublishBots(ctx, []string{"bot-a", "bot-b"}, true)
	if err != nil {
		t.Fatalf("PublishBots returned error instead of per-bot failure: %v", err)
	}
	byID := map[string]im.BotSync{}
	for _, b := range res.Bots {
		byID[b.LocalBotID] = b
	}
	if byID["bot-a"].SyncState != im.BotSyncUnpublished || byID["bot-a"].Failure == nil || byID["bot-a"].Failure.Code != string(im.CodeHandleAlreadyTaken) {
		t.Fatalf("expected bot-a unpublished with HANDLE_ALREADY_TAKEN failure, got %+v", byID["bot-a"])
	}
	if byID["bot-b"].SyncState != im.BotSyncActive {
		t.Fatalf("expected bot-b active despite bot-a failure, got %+v", byID["bot-b"])
	}
}
