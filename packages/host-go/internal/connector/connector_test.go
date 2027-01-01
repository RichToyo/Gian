package connector_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type recordingWaker struct {
	mu       sync.Mutex
	events   []connector.IngestedEvent
	failNext bool
}

func (w *recordingWaker) HandleConnectorEvent(_ context.Context, ev connector.IngestedEvent) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.failNext {
		w.failNext = false
		return errors.New("simulated waker delivery failure")
	}
	w.events = append(w.events, ev)
	return nil
}

func (w *recordingWaker) Events() []connector.IngestedEvent {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]connector.IngestedEvent{}, w.events...)
}

type stubRPC struct {
	failWaitCap bool
}

func (stubRPC) Schema() connector.SchemaDocument {
	return connector.SchemaDocument{
		Protocol:  "gian.tool",
		Version:   1,
		Methods:   []string{"pa.status", "pa.progress"},
		Mutations: []string{"pa.progress"},
		Errors:    []string{"INVALID_ARGUMENT"},
	}
}

func (r stubRPC) HandleRPC(_ context.Context, req connector.RPCRequest) (any, error) {
	if r.failWaitCap && req.Method == "session.wait" {
		return nil, connector.ErrWaitCapExceeded
	}
	return map[string]any{
		"ok":         true,
		"request_id": req.RequestID,
		"data":       map[string]any{"method": req.Method},
	}, nil
}

func newUnixClient(sockPath string) *http.Client {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	return &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", sockPath)
			},
		},
	}
}

func shortTempSocketPath(t *testing.T) string {
	t.Helper()
	shortID := uuid.NewString()[:8]
	p := filepath.Join("/tmp", fmt.Sprintf("gtv1-%s.sock", shortID))
	t.Cleanup(func() { _ = os.Remove(p) })
	return p
}

func setupConnectorEnv(t *testing.T) (*connector.Service, *connector.UDSServer, *recordingWaker, *sqlite.DB, string, string, string) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	botID := "bot-" + uuid.NewString()[:8]
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots (id, name) VALUES (?, ?)`, botID, "Monitor Bot"); err != nil {
		t.Fatalf("seed pa_bot: %v", err)
	}

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	waker := &recordingWaker{}
	sockPath := shortTempSocketPath(t)

	svc, err := connector.NewService(connector.ServiceOptions{
		DB:         db,
		DataDir:    dataDir,
		SocketPath: sockPath,
		Bus:        evBus,
		BotWaker:   waker,
		RPCHandler: stubRPC{failWaitCap: true},
	})
	if err != nil {
		t.Fatalf("new connector service: %v", err)
	}
	uds, err := connector.NewUDSServer(svc)
	if err != nil {
		t.Fatalf("new uds server: %v", err)
	}
	if err := uds.Start(); err != nil {
		t.Fatalf("start uds server: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = uds.Close(ctx)
	})
	return svc, uds, waker, db, dataDir, botID, sockPath
}

func TestUDSConnectorLiveGitHubMonitorFlowAndGuards(t *testing.T) {
	ctx := context.Background()
	svc, _, waker, _, _, botID, sockPath := setupConnectorEnv(t)

	info, err := os.Lstat(sockPath)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 socket, info=%v err=%v", info, err)
	}

	client := newUnixClient(sockPath)
	defer client.CloseIdleConnections()

	// P1-5: Wait cap exceeded over UDS MUST return HTTP 503 (NOT 200).
	waitResp, err := client.Post("http://localhost/rpc", "application/json", strings.NewReader(`{"request_id":"w1","caller_id":"c1","method":"session.wait","params":{"session_id":"s1"}}`))
	if err != nil || waitResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("P1-5: expected HTTP 503 on UDS wait cap, got resp=%v err=%v", waitResp, err)
	}
	_ = waitResp.Body.Close()

	// P1-9: Default wake MUST be false when omitted!
	defaultWakeProv, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "default-quiet"})
	if err != nil {
		t.Fatalf("CreateBinding default wake: %v", err)
	}
	if defaultWakeProv.Binding.Wake {
		t.Fatalf("P1-9: expected default wake=false matching TS, got true")
	}

	// Provision github-monitor with explicit wake=true.
	wakeTrue := true
	prov, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{
		Name:        "github-monitor",
		Description: "GitHub PR watcher",
		Wake:        &wakeTrue,
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	// P2-3: SendCommand MUST be shell-quoted!
	if !strings.HasPrefix(prov.SendCommand, "'") || !strings.HasSuffix(prov.SendCommand, "'") {
		t.Fatalf("P2-3: expected shell-quoted send_command, got %q", prov.SendCommand)
	}

	// Live /bin/sh + curl execution via generated send script.
	payload := `{"id":"gh-pr-42-open","kind":"github.pr","thread_key":"RichToyo/Gian-Dev#42","data":{"repo":"RichToyo/Gian-Dev","pr":42,"action":"opened"}}`
	if _, err := os.Stat("/usr/bin/curl"); err == nil {
		cmd := exec.Command("/bin/sh", prov.SendPath)
		cmd.Stdin = strings.NewReader(payload)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("generated send script failed: %v output=%s", err, string(out))
		}
		if !strings.Contains(string(out), `"duplicate":false`) {
			t.Fatalf("unexpected send script output: %s", string(out))
		}
	}

	// P1-19: Empty Origin header MUST still be rejected with 403!
	emptyOriginReq, _ := http.NewRequest(http.MethodPost, "http://localhost/integrations/pa/events", strings.NewReader(payload))
	emptyOriginReq.Header["Origin"] = []string{""}
	emptyOriginReq.Header.Set("Authorization", "Bearer "+prov.Token)
	emptyOriginReq.Header.Set("Content-Type", "application/json")
	emptyOriginResp, err := client.Do(emptyOriginReq)
	if err != nil || emptyOriginResp.StatusCode != http.StatusForbidden {
		t.Fatalf("P1-19: expected 403 for empty Origin header, got resp=%v err=%v", emptyOriginResp, err)
	}
	_ = emptyOriginResp.Body.Close()

	// P1-8: Failed waker MUST NOT poison dedupe; retrying same event ID delivers cleanly!
	waker.failNext = true
	retryPayload := `{"id":"evt-retry-1","kind":"github.ci","data":{"ok":true}}`
	r1, _ := http.NewRequest(http.MethodPost, "http://localhost/integrations/pa/events", strings.NewReader(retryPayload))
	r1.Header.Set("Authorization", "Bearer "+prov.Token)
	r1.Header.Set("Content-Type", "application/json")
	resp1, err := client.Do(r1)
	if err != nil || resp1.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on waker failure, got resp=%v err=%v", resp1, err)
	}
	_ = resp1.Body.Close()

	r2, _ := http.NewRequest(http.MethodPost, "http://localhost/integrations/pa/events", strings.NewReader(retryPayload))
	r2.Header.Set("Authorization", "Bearer "+prov.Token)
	r2.Header.Set("Content-Type", "application/json")
	resp2, err := client.Do(r2)
	if err != nil || resp2.StatusCode != http.StatusAccepted {
		t.Fatalf("P1-8: retry after failed waker expected 202 (not 200 duplicate!), got resp=%v err=%v", resp2, err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if !strings.Contains(string(body2), `"duplicate":false`) {
		t.Fatalf("P1-8: expected duplicate:false on clean retry, got %s", string(body2))
	}

	// P1-8: Revoking binding after pre-auth MUST reject IngestEvent with ErrUnauthorized (no wake!).
	preAuthed := prov.Binding
	if _, err := svc.RevokeBinding(ctx, botID, prov.Binding.ID); err != nil {
		t.Fatalf("RevokeBinding: %v", err)
	}
	beforeCount := len(waker.Events())
	if _, err := svc.IngestEvent(ctx, preAuthed, []byte(`{"id":"evt-post-revoke","kind":"github.ci","data":{"x":1}}`)); !errors.Is(err, connector.ErrUnauthorized) {
		t.Fatalf("P1-8: expected ErrUnauthorized when ingesting with revoked binding, got %v", err)
	}
	if len(waker.Events()) != beforeCount {
		t.Fatalf("P1-8: revoked binding woke bot!")
	}
}

func TestP17SocketOwnershipLiveSilentListenerAndReplacementInode(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	// P1-7 Probe 1: Live silent listener (accepts connections, NEVER responds to HTTP /ping)
	// MUST NOT be unlinked/replaced on Start()!
	silentSock := shortTempSocketPath(t)
	silentLn, err := net.Listen("unix", silentSock)
	if err != nil {
		t.Fatalf("listen silent unix socket: %v", err)
	}
	defer silentLn.Close()
	go func() {
		for {
			c, err := silentLn.Accept()
			if err != nil {
				return
			}
			// Keep connection open briefly without writing HTTP response.
			time.Sleep(50 * time.Millisecond)
			_ = c.Close()
		}
	}()

	svc1, _ := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, SocketPath: silentSock})
	uds1, _ := connector.NewUDSServer(svc1)
	if err := uds1.Start(); !errors.Is(err, connector.ErrSocketInUse) {
		t.Fatalf("P1-7: expected ErrSocketInUse for live silent listener, got %v", err)
	}

	// P1-7 Probe 2: If the socket path is replaced by a different inode before Close(),
	// Close() MUST NOT delete the replacement socket!
	ownedSock := shortTempSocketPath(t)
	svc2, _ := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, SocketPath: ownedSock})
	uds2, _ := connector.NewUDSServer(svc2)
	if err := uds2.Start(); err != nil {
		t.Fatalf("start uds2: %v", err)
	}
	// Replace socket path with a brand new socket file (different inode).
	_ = os.Remove(ownedSock)
	replLn, err := net.Listen("unix", ownedSock)
	if err != nil {
		t.Fatalf("create replacement socket: %v", err)
	}
	defer replLn.Close()

	// Closing uds2 MUST preserve the replacement socket file!
	_ = uds2.Close(ctx)
	if _, err := os.Lstat(ownedSock); os.IsNotExist(err) {
		t.Fatalf("P1-7: Close() deleted replacement socket with a different inode!")
	}
}

func TestP19OwnerRevokedNamePersistenceAndP23QuotedPaths(t *testing.T) {
	ctx := context.Background()
	// DataDir with space AND apostrophe to verify P2-3 shell quoting!
	base := t.TempDir()
	trickyDir := filepath.Join(base, "dir with space and 'quote'")
	if err := os.MkdirAll(trickyDir, 0o700); err != nil {
		t.Fatalf("mkdir tricky: %v", err)
	}
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(trickyDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	botID := "bot-p19"
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO pa_bots (id, name) VALUES (?, 'P19 Bot')`, botID)
	sockPath := shortTempSocketPath(t)

	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: trickyDir, SocketPath: sockPath})
	if err != nil {
		t.Fatalf("new svc: %v", err)
	}
	prov, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "blocked-hook"})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	if !strings.Contains(prov.SendCommand, `'\''quote'\''`) {
		t.Fatalf("P2-3: expected single-quote escaping in send_command, got %q", prov.SendCommand)
	}

	// Owner revokes -> recreate MUST be blocked even after recreating a fresh Service instance (persisted in DB)!
	if _, err := svc.RevokeBindingByOwner(ctx, botID, prov.Binding.ID); err != nil {
		t.Fatalf("RevokeBindingByOwner: %v", err)
	}
	svcRestarted, _ := connector.NewService(connector.ServiceOptions{DB: db, DataDir: trickyDir, SocketPath: sockPath})
	if _, err := svcRestarted.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "BLOCKED-HOOK"}); !errors.Is(err, connector.ErrForbidden) {
		t.Fatalf("P1-9: expected ErrForbidden recreating owner-revoked name after restart, got %v", err)
	}
}

func TestP122RealHealthAndTestProbing(t *testing.T) {
	ctx := context.Background()
	svc, _, _, _, _, _, _ := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. Live mock MCP HTTP server -> healthy & OK=true.
	liveMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"live-mcp","version":"1.0.0"}}}`))
	}))
	defer liveMCP.Close()

	liveConn, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Live MCP", Transport: "streamable-http", URL: liveMCP.URL, Enabled: true,
	})
	if err != nil {
		t.Fatalf("create live connector: %v", err)
	}
	hLive, err := svc.CheckExternalHealth(ctx, liveConn.ID)
	if err != nil || hLive.Status != "healthy" {
		t.Fatalf("P1-22: expected healthy for live MCP endpoint, got %+v err=%v", hLive, err)
	}

	// 2. Unreachable HTTP endpoint -> MUST report unhealthy & OK=false (NOT healthy!).
	deadConn, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Dead MCP", Transport: "streamable-http", URL: "http://127.0.0.1:1/unreachable", Enabled: true,
	})
	if err != nil {
		t.Fatalf("create dead connector: %v", err)
	}
	tDead, err := svc.TestExternalConnector(ctx, deadConn.ID)
	if err != nil || tDead.OK {
		t.Fatalf("P1-22: unreachable endpoint MUST report OK=false, got %+v err=%v", tDead, err)
	}

	// 3. Nonexistent stdio executable -> MUST report unhealthy & OK=false; `/bin/sh` -> healthy.
	badStdio, _ := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Bad Stdio", Transport: "stdio", Command: "/nonexistent/mcp-binary-xyz", Enabled: true,
	})
	if h, err := svc.CheckExternalHealth(ctx, badStdio.ID); err != nil || h.Status != "unhealthy" {
		t.Fatalf("missing executable health: %+v err=%v", h, err)
	}
	tBadStdio, _ := svc.TestExternalConnector(ctx, badStdio.ID)
	if tBadStdio.OK {
		t.Fatalf("P1-22: nonexistent stdio binary MUST report OK=false, got %+v", tBadStdio)
	}
	goodStdio, _ := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Good Stdio", Transport: "stdio", Command: "/bin/sh", Enabled: true,
	})
	shellHealth, err := svc.CheckExternalHealth(ctx, goodStdio.ID)
	if err != nil || shellHealth.Status != "healthy" {
		t.Fatalf("executable check: %+v err=%v", shellHealth, err)
	}
	nonMCP, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Not MCP", Transport: "stdio", Command: "/usr/bin/true", Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res, err := svc.TestExternalConnector(ctx, nonMCP.ID); err != nil || res.OK {
		t.Fatalf("an executable alone cannot pass MCP discovery: %+v err=%v", res, err)
	}
}

func TestConnectorPersistentRateLimitAndPerBotCap(t *testing.T) {
	ctx := context.Background()
	svc, _, _, db, dataDir, botID, sockPath := setupConnectorEnv(t)

	var first connector.ProvisionResult
	for i := 0; i < connector.MaxActiveConnectorsPerBot; i++ {
		res, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{
			Name: fmt.Sprintf("hook-%d", i),
		})
		if err != nil {
			t.Fatalf("CreateBinding #%d: %v", i, err)
		}
		if i == 0 {
			first = res
		}
	}
	if _, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "hook-overflow"}); err == nil {
		t.Fatalf("expected per-bot limit error on 9th connector")
	}

	client := newUnixClient(sockPath)
	defer client.CloseIdleConnections()
	for i := 0; i < connector.EventsPerMinutePerBot; i++ {
		body := fmt.Sprintf(`{"id":"rate-%d","kind":"github.push","data":{"n":%d}}`, i, i)
		req, _ := http.NewRequest(http.MethodPost, "http://localhost/integrations/pa/events", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+first.Token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode != http.StatusAccepted {
			t.Fatalf("event #%d expected 202, got resp=%v err=%v", i, resp, err)
		}
		_ = resp.Body.Close()
	}

	// P1-9: Even a brand new Service instance (simulating Host restart) MUST enforce persistent rate limit!
	restartedSvc, _ := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dataDir, SocketPath: sockPath})
	if _, err := restartedSvc.IngestEvent(ctx, first.Binding, []byte(`{"id":"rate-after-restart","kind":"github.push","data":{"n":99}}`)); !errors.Is(err, connector.ErrRateLimited) {
		t.Fatalf("P1-9: expected persistent ErrRateLimited after restart, got %v", err)
	}
}

type blockingWaker struct {
	mu      sync.Mutex
	calls   int
	entered chan struct{}
	release chan struct{}
}

func (b *blockingWaker) HandleConnectorEvent(_ context.Context, _ connector.IngestedEvent) error {
	b.mu.Lock()
	b.calls++
	b.mu.Unlock()
	if b.entered != nil {
		select {
		case b.entered <- struct{}{}:
		default:
		}
	}
	if b.release != nil {
		<-b.release
	}
	return nil
}

func (b *blockingWaker) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls
}

func TestRound2ConnectorProbesP02P16P115P117(t *testing.T) {
	ctx := context.Background()

	// P0-2: Symlink planted at bots/<botID>/connectors pointing outside MUST be rejected with ZERO files written outside!
	svcSym, _, _, _, dataDirSym, botSym, _ := setupConnectorEnv(t)
	outsideDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dataDirSym, "bots", botSym), 0o700); err != nil {
		t.Fatalf("mkdir bot: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dataDirSym, "bots", botSym, "connectors")); err != nil {
		t.Fatalf("symlink connectors: %v", err)
	}
	if _, err := svcSym.CreateBinding(ctx, botSym, connector.CreateBindingRequest{Name: "escaped-conn"}); err == nil {
		t.Fatalf("P0-2: CreateBinding MUST reject symlinked connectors dir")
	}
	entries, err := os.ReadDir(outsideDir)
	if err != nil {
		t.Fatalf("readdir outsideDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("P0-2: symlink escape wrote %d files into outsideDir!", len(entries))
	}

	// P1-6: Two simultaneous identical github-monitor sends MUST NOT wake twice!
	svc, _, _, _, _, botID, _ := setupConnectorEnv(t)
	bw := &blockingWaker{
		entered: make(chan struct{}, 4),
		release: make(chan struct{}),
	}
	svc.SetBotWaker(bw)
	wakeTrue := true
	prov, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{
		Name: "github-monitor",
		Wake: &wakeTrue,
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	binding, err := svc.AuthenticateBearer(ctx, "Bearer "+prov.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer: %v", err)
	}

	rawEvent := []byte(`{"id":"evt-concurrent-1","kind":"pr_opened","data":{"pr":42}}`)
	type resPair struct {
		resp connector.IngestEventResponse
		err  error
	}
	ch1 := make(chan resPair, 1)
	go func() {
		r, e := svc.IngestEvent(ctx, binding, rawEvent)
		ch1 <- resPair{r, e}
	}()
	// Wait until request 1 is inside waker with live 'pending' audit reservation.
	<-bw.entered

	// Request 2 arrives simultaneously with identical event_id & payload!
	resp2, err2 := svc.IngestEvent(ctx, binding, rawEvent)
	// Release request 1.
	close(bw.release)
	r1 := <-ch1

	if r1.err != nil || r1.resp.Duplicate {
		t.Fatalf("P1-6: request 1 should succeed with duplicate=false, got %+v err=%v", r1.resp, r1.err)
	}
	if err2 != nil || !resp2.Duplicate || !resp2.Deduplicated {
		t.Fatalf("simultaneous retry must deduplicate without replacing the live reservation: %+v, %v", resp2, err2)
	}
	if bw.count() != 1 {
		t.Fatalf("P1-6: expected exactly 1 bot wake for simultaneous identical sends, got %d", bw.count())
	}

	// Subsequent retry AFTER acceptance cleanly returns duplicate:true without waking again.
	resp3, err3 := svc.IngestEvent(ctx, binding, rawEvent)
	if err3 != nil || !resp3.Duplicate || bw.count() != 1 {
		t.Fatalf("P1-6: post-acceptance replay expected duplicate=true with still 1 wake, got %+v err=%v wakes=%d", resp3, err3, bw.count())
	}

	// P1-15: Both /api/pa/bots/{id}/connectors and /api/bots/{id}/connectors aliases MUST work!
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	for _, path := range []string{"/api/pa/bots/" + botID + "/connectors", "/api/bots/" + botID + "/connectors"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "github-monitor") {
			t.Fatalf("P1-15: GET %s failed: status=%d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// P1-17: Empty HTTP 204 MUST report unhealthy; valid JSON-RPC initialize MUST report healthy!
	srv204 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv204.Close()
	c204, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Empty 204", Transport: "streamable-http", URL: srv204.URL, Enabled: true,
	})
	if err != nil {
		t.Fatalf("CreateExternalConnector 204: %v", err)
	}
	h204, err := svc.CheckExternalHealth(ctx, c204.ID)
	if err != nil {
		t.Fatalf("CheckExternalHealth 204: %v", err)
	}
	if h204.Status != "unhealthy" {
		t.Fatalf("P1-17: HTTP 204 MUST be unhealthy, got %+v", h204)
	}

	srvOK := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"ok","version":"1.0"}}}`))
	}))
	defer srvOK.Close()
	cOK, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Valid MCP", Transport: "streamable-http", URL: srvOK.URL, Enabled: true,
	})
	if err != nil {
		t.Fatalf("CreateExternalConnector OK: %v", err)
	}
	hOK, err := svc.CheckExternalHealth(ctx, cOK.ID)
	if err != nil {
		t.Fatalf("CheckExternalHealth OK: %v", err)
	}
	if hOK.Status != "healthy" {
		t.Fatalf("P1-17: valid JSON-RPC initialize MUST be healthy, got %+v", hOK)
	}
}

// TestRound3ConnectorProbes locks down P1-6 (rotation during wake must not cause duplicate wake)
// and P1-17 (reject unsupported protocolVersion and missing capabilities/serverInfo).
func TestRound3ConnectorProbes(t *testing.T) {
	ctx := context.Background()
	svc, _, _, _, _, botID, _ := setupConnectorEnv(t)

	// 1. P1-6: Rotate credential while waker is executing -> accepted evidence MUST be preserved
	// so retrying with the rotated token returns duplicate:true and NEVER wakes a second time!
	bw := &blockingWaker{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	svc.SetBotWaker(bw)
	wakeTrue := true
	prov, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{
		Name: "rotate-during-wake",
		Wake: &wakeTrue,
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	origBinding, err := svc.AuthenticateBearer(ctx, "Bearer "+prov.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer orig: %v", err)
	}

	rawEv := []byte(`{"id":"evt-rot-1","kind":"push","data":{"sha":"abc"}}`)
	type resPair struct {
		resp connector.IngestEventResponse
		err  error
	}
	done := make(chan resPair, 1)
	go func() {
		r, e := svc.IngestEvent(ctx, origBinding, rawEv)
		done <- resPair{r, e}
	}()
	// Wait until waker has been entered (wake side effect in progress).
	<-bw.entered
	// Rotate credential concurrently while wake is running!
	rotProv, err := svc.RotateBinding(ctx, botID, prov.Binding.ID)
	if err != nil {
		t.Fatalf("RotateBinding during wake: %v", err)
	}
	// Let waker succeed.
	close(bw.release)
	r1 := <-done
	if r1.err != nil || r1.resp.Duplicate {
		t.Fatalf("P1-6: accepted wake during concurrent rotation MUST succeed without losing acceptance, got %+v err=%v", r1.resp, r1.err)
	}
	// Retry with the new rotated credential -> MUST see duplicate:true and STILL only 1 wake!
	newBinding, err := svc.AuthenticateBearer(ctx, "Bearer "+rotProv.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer rotated: %v", err)
	}
	r2, err := svc.IngestEvent(ctx, newBinding, rawEv)
	if err != nil || !r2.Duplicate {
		t.Fatalf("P1-6: retry after rotation-during-wake MUST return duplicate=true, got %+v err=%v", r2, err)
	}
	if bw.count() != 1 {
		t.Fatalf("P1-6: expected exactly 1 wake (no duplicate wake after rotation), got %d", bw.count())
	}

	// 2. P1-17: Reject nonsense protocolVersion, missing capabilities, and missing serverInfo!
	badPayloads := []struct {
		name string
		body string
	}{
		{"nonsense-version", `{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"nonsense","capabilities":{"tools":{}},"serverInfo":{"name":"x"}}}`},
		{"missing-capabilities", `{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"x"}}}`},
		{"empty-capabilities", `{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"x"}}}`},
		{"missing-serverInfo", `{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}`},
		{"empty-serverInfo-name", `{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"  "}}}`},
	}
	for _, tc := range badPayloads {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(tc.body))
		}))
		c, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
			Name: tc.name, Transport: "streamable-http", URL: srv.URL, Enabled: true,
		})
		if err != nil {
			srv.Close()
			t.Fatalf("CreateExternalConnector %s: %v", tc.name, err)
		}
		h, err := svc.CheckExternalHealth(ctx, c.ID)
		srv.Close()
		if err != nil {
			t.Fatalf("CheckExternalHealth %s: %v", tc.name, err)
		}
		if h.Status != "unhealthy" {
			t.Fatalf("P1-17 (%s): expected unhealthy, got %+v", tc.name, h)
		}
	}
}

// TestR5_ConnectorEmptyCapabilitiesRejected locks down P1-9: HTTP 200 with supported
// protocolVersion and valid serverInfo but empty capabilities:{} MUST be rejected as unhealthy.
func TestR5_ConnectorEmptyCapabilitiesRejected(t *testing.T) {
	ctx := context.Background()
	svc, _, _, _, _, _, _ := setupConnectorEnv(t)

	srvEmptyCaps := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":"health-probe","result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"empty-caps-srv","version":"1.0"}}}`))
	}))
	defer srvEmptyCaps.Close()

	c, err := svc.CreateExternalConnector(ctx, connector.ExternalConnector{
		Name: "Empty Caps", Transport: "streamable-http", URL: srvEmptyCaps.URL, Enabled: true,
	})
	if err != nil {
		t.Fatalf("CreateExternalConnector: %v", err)
	}
	h, err := svc.CheckExternalHealth(ctx, c.ID)
	if err != nil {
		t.Fatalf("CheckExternalHealth: %v", err)
	}
	if h.Status != "unhealthy" {
		t.Fatalf("P1-9: empty capabilities:{} MUST report unhealthy, got %+v", h)
	}
}

type committedWakeErr struct {
	msg string
}

func (e committedWakeErr) Error() string           { return e.msg }
func (e committedWakeErr) DeliveryCommitted() bool { return true }

type postDeliveryFailWaker struct {
	mu    sync.Mutex
	calls int
}

func (w *postDeliveryFailWaker) HandleConnectorEvent(_ context.Context, _ connector.IngestedEvent) error {
	w.mu.Lock()
	w.calls++
	w.mu.Unlock()
	return committedWakeErr{msg: "event linkage failed after delivery committed"}
}

func (w *postDeliveryFailWaker) count() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.calls
}

// TestR7_ConnectorWakePostDeliveryNoDuplicate locks down P1-4 (R6): when a bot wake commits
// delivery and then fails post-delivery metadata persistence, connector ingest MUST transition
// audit to non-reclaimable 'ambiguous' so a subsequent identical ingress NEVER triggers a 2nd wake!
func TestR7_ConnectorWakePostDeliveryNoDuplicate(t *testing.T) {
	ctx := context.Background()
	svc, _, _, _, _, botID, _ := setupConnectorEnv(t)

	waker := &postDeliveryFailWaker{}
	svc.SetBotWaker(waker)
	wakeTrue := true
	prov, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{
		Name: "post-deliv-hook",
		Wake: &wakeTrue,
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	binding, err := svc.AuthenticateBearer(ctx, "Bearer "+prov.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer: %v", err)
	}

	rawEv := []byte(`{"id":"evt-post-deliv-1","kind":"issue","data":{"num":1}}`)
	if _, err := svc.IngestEvent(ctx, binding, rawEv); err == nil {
		t.Fatalf("P1-4: expected post-delivery error on first ingest")
	}
	if waker.count() != 1 {
		t.Fatalf("P1-4: expected 1 wake call after first ingest, got %d", waker.count())
	}
	// Identical retry MUST return ErrConflict (ambiguous) and NEVER invoke waker a second time!
	if _, err := svc.IngestEvent(ctx, binding, rawEv); !errors.Is(err, connector.ErrConflict) {
		t.Fatalf("P1-4: identical retry after ambiguous post-delivery wake MUST fail with ErrConflict, got %v", err)
	}
	if waker.count() != 1 {
		t.Fatalf("P1-4: duplicate wake occurred after post-delivery failure! calls=%d (expected 1)", waker.count())
	}
}

// TestR7_ConnectorAuditInsertAndConcurrentQuota locks down Round 7 findings:
// - R7-P1-5: Ignored initial pa_connector_audit INSERT (0 rows affected) MUST fail closed BEFORE invoking waker.
// - R7-P1-6(a): Two concurrent Service instances sharing one SQLite DB MUST strictly enforce the 12/min/bot quota (never admit 13).
// - R7-P1-6(b): Fixed-width UTC timestamp comparison MUST reject event 13 at +59.9s and admit only at >= +60.0s.
func TestR7_ConnectorAuditInsertAndConcurrentQuota(t *testing.T) {
	ctx := context.Background()
	svc1, _, _, db, dataDir, botID, _ := setupConnectorEnv(t)

	// 1. R7-P1-5: Ignored initial audit INSERT MUST fail closed with 0 waker calls!
	waker := &postDeliveryFailWaker{}
	svc1.SetBotWaker(waker)
	wakeTrue := true
	prov, err := svc1.CreateBinding(ctx, botID, connector.CreateBindingRequest{
		Name: "r7-audit-ign",
		Wake: &wakeTrue,
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	binding, err := svc1.AuthenticateBearer(ctx, "Bearer "+prov.Token)
	if err != nil {
		t.Fatalf("AuthenticateBearer: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r7_audit_ins BEFORE INSERT ON pa_connector_audit
		WHEN NEW.event_id = 'evt-r7-ign-1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r7_audit_ins: %v", err)
	}
	_, insIgnErr := svc1.IngestEvent(ctx, binding, []byte(`{"id":"evt-r7-ign-1","kind":"issue","data":{"n":1}}`))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r7_audit_ins`)
	if insIgnErr == nil {
		t.Fatalf("R7-P1-5: ignored initial audit INSERT MUST fail closed")
	}
	if waker.count() != 0 {
		t.Fatalf("R7-P1-5: waker MUST NOT be invoked when initial audit INSERT affected 0 rows, got %d calls", waker.count())
	}

	// 2. R7-P1-6(a): Two separate Service instances sharing SQLite concurrently submitting 16 unique events
	// MUST admit EXACTLY 12 and reject 4 with ErrRateLimited!
	fixedTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	sharedClock := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return fixedTime
	}
	svcA, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dataDir, Clock: sharedClock})
	if err != nil {
		t.Fatalf("NewService svcA: %v", err)
	}
	svcB, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dataDir, Clock: sharedClock})
	if err != nil {
		t.Fatalf("NewService svcB: %v", err)
	}
	const totalReqs = 16
	var admitted, rateLimited, otherErrs int
	var resMu sync.Mutex
	var wg sync.WaitGroup
	startCh := make(chan struct{})
	for i := 0; i < totalReqs; i++ {
		wg.Add(1)
		idx := i
		go func() {
			defer wg.Done()
			<-startCh
			targetSvc := svcA
			if idx%2 == 1 {
				targetSvc = svcB
			}
			payload := []byte(fmt.Sprintf(`{"id":"evt-r7-q-%d","kind":"ping","data":{"i":%d}}`, idx, idx))
			_, iErr := targetSvc.IngestEvent(ctx, binding, payload)
			resMu.Lock()
			if iErr == nil {
				admitted++
			} else if errors.Is(iErr, connector.ErrRateLimited) {
				rateLimited++
			} else {
				otherErrs++
			}
			resMu.Unlock()
		}()
	}
	close(startCh)
	wg.Wait()
	if admitted != connector.EventsPerMinutePerBot || rateLimited != totalReqs-connector.EventsPerMinutePerBot || otherErrs != 0 {
		t.Fatalf("R7-P1-6(a): two concurrent services expected admitted=%d rateLimited=%d other=0, got admitted=%d rateLimited=%d other=%d",
			connector.EventsPerMinutePerBot, totalReqs-connector.EventsPerMinutePerBot, admitted, rateLimited, otherErrs)
	}

	// 3. R7-P1-6(b): Fixed-width UTC timestamp comparison MUST reject event 13 at +59.9s (exact whole-second boundary)!
	clkMu.Lock()
	fixedTime = fixedTime.Add(59900 * time.Millisecond) // 2026-12-13T12:00:59.900000000Z (cutoff 11:59:59.900000000Z < 12:00:00.000000000Z)
	clkMu.Unlock()
	if _, err := svcA.IngestEvent(ctx, binding, []byte(`{"id":"evt-r7-59s9","kind":"ping","data":{"t":59.9}}`)); !errors.Is(err, connector.ErrRateLimited) {
		t.Fatalf("R7-P1-6(b): event 13 at +59.9s MUST be rate-limited, got %v", err)
	}
	// At +60.0s (cutoff == 12:00:00.000000000Z, created_at > cutoff is false for the 12 events at T0), event 13 MUST succeed!
	clkMu.Lock()
	fixedTime = time.Date(2026, 12, 13, 12, 1, 0, 0, time.UTC)
	clkMu.Unlock()
	if _, err := svcA.IngestEvent(ctx, binding, []byte(`{"id":"evt-r7-60s","kind":"ping","data":{"t":60.0}}`)); err != nil {
		t.Fatalf("R7-P1-6(b): event 13 at +60.0s MUST succeed, got %v", err)
	}
}
