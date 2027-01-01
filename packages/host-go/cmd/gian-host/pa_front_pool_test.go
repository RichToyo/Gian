package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// Runs only in the existing subprocess stub. All control files live in the
// test fixture or in its isolated session directory, never the user's home.
func warmPoolProxyControl(t *testing.T, control, method string, out *proxy.NDJSONWriter, sess proxy.WireSession, transport proxy.HostServiceTransport) {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		os.Exit(8)
	}
	trace, err := os.OpenFile(filepath.Join(dir, "stages"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		os.Exit(8)
	}
	_, _ = fmt.Fprintln(trace, method)
	_ = trace.Close()
	aggregate, err := os.OpenFile(filepath.Join(control, "rpc-trace"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		os.Exit(8)
	}
	_, _ = fmt.Fprintf(aggregate, "%s %s\n", dir, method)
	_ = aggregate.Close()
	if method == "initialize" {
		paths, err := os.OpenFile(filepath.Join(control, "spawn-paths"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			os.Exit(8)
		}
		_, _ = fmt.Fprintln(paths, dir)
		_ = paths.Close()
		_ = os.WriteFile(filepath.Join(dir, "pid"), []byte(fmt.Sprint(os.Getpid())), 0600)
		marker := filepath.Join(dir, "initializing")
		if os.Rename(filepath.Join(control, "hold-next"), marker) == nil {
			for {
				if _, err := os.Stat(marker); err != nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	}
	if method != "turn.start" && sess.ID != "" {
		raw, _ := json.Marshal(transport)
		_ = os.WriteFile(filepath.Join(dir, "transport.json"), raw, 0600)
	}
	if method == "session.create" {
		_ = os.WriteFile(filepath.Join(dir, "pid"), []byte(fmt.Sprint(os.Getpid())), 0600)
		// Wait for the session.create response to be published before injecting an
		// exact-session protocol fault. NDJSONWriter serializes concurrent frames.
		go func() {
			for {
				if _, err := os.Stat(filepath.Join(dir, "exit")); err == nil {
					os.Exit(0)
				}
				if _, err := os.Stat(filepath.Join(dir, "fault")); err == nil {
					raw, _ := os.ReadFile(filepath.Join(dir, "session.json"))
					var s proxy.WireSession
					if json.Unmarshal(raw, &s) == nil && s.ID != "" {
						_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "method": "session.updated", "params": map[string]any{
							"sessionId": s.ID, "streamId": s.StreamID, "data": "invalid session data"}})
						return
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()
	}
	if sess.ID != "" {
		raw, _ := json.Marshal(sess)
		_ = os.WriteFile(filepath.Join(dir, "session.json"), raw, 0600)
	}
}

type warmFixture struct {
	h    *ackHost
	f    *paFront
	p    *frontPool
	cfg  pa.FrontSettings
	logs *frontLogBuffer
}

func newWarmFixture(t *testing.T, ttl time.Duration) *warmFixture {
	t.Helper()
	h := ackFixture(t, nil)
	installAckProxy(h)
	path := filepath.Join(h.root, "proxies", "cc-proxy")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("#!/bin/sh\ncase \"$PWD\" in */gian-pa-front-*) GIAN_WARM_POOL_STUB='%s' GIAN_ACK_STUB='%s' exec '%s' -test.run='^TestAckProxy$';; esac\n", h.root, filepath.Join(h.root, "hanging-turns"), os.Args[0])
	if err := os.WriteFile(path, append([]byte(script), original...), 0755); err != nil {
		t.Fatal(err)
	}
	h.start()
	f := h.m45.imFlow.(*imRequestFlow).front
	f.Close()
	logs := &frontLogBuffer{}
	f.logger = slog.New(slog.NewJSONHandler(logs, nil))
	b, err := f.engine.GetBot(t.Context(), h.botPA.ID)
	if err != nil {
		t.Fatal(err)
	}
	p := newFrontPool(context.Background(), f, ttl, 20*time.Millisecond, time.Minute)
	f.pool = p
	p.start()
	t.Cleanup(f.Close)
	return &warmFixture{h: h, f: f, p: p, cfg: b.Front, logs: logs}
}

func (w *warmFixture) ready(t *testing.T) *frontStandby {
	t.Helper()
	var e *frontStandby
	w.h.eventually("a ready standby", func() bool {
		w.p.mu.Lock()
		defer w.p.mu.Unlock()
		e = w.p.ready[frontKey(w.cfg)]
		return e != nil && e.available
	})
	return e
}

func awaitFrontDone(t *testing.T, e *frontStandby) {
	t.Helper()
	select {
	case <-e.done:
	case <-time.After(5 * time.Second):
		t.Fatal("standby cleanup did not finish")
	}
}

func assertFrontGone(t *testing.T, s *frontSlot, transport proxy.HostServiceTransport) {
	t.Helper()
	select {
	case <-s.client.WaitDone():
	default:
		t.Fatal("proxy process still running")
	}
	if _, err := os.Stat(s.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("isolated directory remains: %v", err)
	}
	if transport.URL != "" {
		u, _ := url.Parse(transport.URL)
		conn, err := net.DialTimeout("tcp4", u.Host, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			t.Fatal("loopback listener remains open")
		}
	}
}

func frontTransport(t *testing.T, s *frontSlot) proxy.HostServiceTransport {
	t.Helper()
	// A session.get creates the stub's transport record without changing state.
	if _, err := s.client.SessionGet(t.Context(), s.sid); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(s.dir, "transport.json"))
	if err != nil {
		t.Fatal(err)
	}
	var transport proxy.HostServiceTransport
	if err := json.Unmarshal(raw, &transport); err != nil {
		t.Fatal(err)
	}
	return transport
}

func (w *warmFixture) request(t *testing.T, id string) parequest.Request {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	w.h.exec(`INSERT INTO pa_requests (id,bot_id,conversation_id,message_id,message_key,sender,state,ack_state,epoch,created_at,active_since,updated_at)
 VALUES (?,?,?,?,?,'owner','main_queued','open',1,?,?,?)`, id, w.h.botPA.ID, w.h.dm, id, id, now, now, now)
	return parequest.Request{ID: id, BotID: w.h.botPA.ID, ConversationID: w.h.dm, Epoch: 1}
}

func (w *warmFixture) telemetry(t *testing.T, n int) []map[string]any {
	t.Helper()
	var entries []map[string]any
	w.h.eventually("latency telemetry", func() bool {
		entries = nil
		for _, line := range strings.Split(w.logs.String(), "\n") {
			var e map[string]any
			if json.Unmarshal([]byte(line), &e) == nil && e["msg"] == "pa front latency" {
				entries = append(entries, e)
			}
		}
		return len(entries) >= n
	})
	return entries
}

func TestPAFrontWarmHitSingleUseTeardownAndReplenish(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	e := w.ready(t)
	s := e.slot
	transport := frontTransport(t, s)
	traceBefore, err := os.ReadFile(filepath.Join(s.dir, "stages"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(traceBefore), "initialize") != 1 || strings.Count(string(traceBefore), "session.create") != 1 {
		t.Fatalf("missing cold stages: %s", traceBefore)
	}
	// Use the full owner-message path to exercise a successful grant and ack.
	m := w.h.say(w.h.dm, "q-hold", "")
	w.h.agentGets("turn q-hold")
	w.h.eventually("a warm ack", func() bool { return w.h.request(w.h.botPA, m).Ack == parequest.AckSent })
	logs := w.telemetry(t, 1)
	if logs[0]["warm_hit"] != true || logs[0]["outcome"] != "success" {
		t.Fatalf("unexpected telemetry: %v", logs[0])
	}
	for _, key := range []string{"spawn_ms", "init_ms", "session_create_ms", "resolve_opts_ms"} {
		if logs[0][key] != float64(0) {
			t.Fatalf("warm turn ran %s", key)
		}
	}
	awaitFrontDone(t, e)
	assertFrontGone(t, s, transport)
	trace, err := os.ReadFile(filepath.Join(w.h.root, "rpc-trace"))
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"initialize", "session.create", "turn.start"} {
		if strings.Count(string(trace), s.dir+" "+method+"\n") != 1 {
			t.Fatalf("warm claim repeated or skipped %s", method)
		}
	}
	fresh := w.ready(t)
	if fresh == e || fresh.slot.sid == s.sid || fresh.slot.dir == s.dir {
		t.Fatal("a consumed standby was reused")
	}
	// A second turn must consume the fresh session, with a separate grant fence.
	req := w.request(t, "warm-second")
	_ = w.f.turn(t.Context(), req, "second private owner message", pafront.Grant{}, w.cfg)
	awaitFrontDone(t, fresh)
	if w.telemetry(t, 2)[1]["warm_hit"] != true {
		t.Fatal("second turn did not claim fresh standby")
	}
	w.h.release()
}

func TestPAFrontWarmUnclaimedDiscoveryAndCallDenied(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	s := w.ready(t).slot
	transport := frontTransport(t, s)
	for _, method := range []string{"initialize", "tools/list", "tools/call"} {
		body := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":%q,"params":{"name":"pa_front_respond","arguments":{"kind":"ack","text":"Never execute this."}}}`, method)
		req, _ := http.NewRequest(http.MethodPost, transport.URL, strings.NewReader(body))
		req.Header.Set("Authorization", transport.Headers["Authorization"])
		req.Header.Set("Content-Type", "application/json")
		client := &http.Client{Timeout: time.Second}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		var reply map[string]any
		if json.Unmarshal(raw, &reply) != nil {
			t.Fatal("invalid MCP reply")
		}
		_, denied := reply["error"]
		if denied != (method == "tools/call") {
			t.Fatalf("unexpected discovery/denial result for %s", method)
		}
	}
	if _, err := s.dispatch(pafront.RespondMethod, json.RawMessage(`{}`)); !errors.Is(err, pafront.ErrDenied) {
		t.Fatalf("pre-claim call must hard-fail: %v", err)
	}
	if s.call != nil {
		t.Fatal("discovery installed a call delegate")
	}
}

func TestPAFrontWarmIdleFaultAndExitColdFallback(t *testing.T) {
	for _, mode := range []string{"fault", "exit"} {
		t.Run(mode, func(t *testing.T) {
			w := newWarmFixture(t, time.Minute)
			e := w.ready(t)
			transport := frontTransport(t, e.slot)
			if err := os.WriteFile(filepath.Join(e.slot.dir, mode), []byte("trigger"), 0600); err != nil {
				t.Fatal(err)
			}
			awaitFrontDone(t, e)
			assertFrontGone(t, e.slot, transport)
			req := w.request(t, "fallback-"+mode)
			_ = w.f.turn(t.Context(), req, "private cold fallback prompt", pafront.Grant{}, w.cfg)
			if w.telemetry(t, 1)[0]["warm_hit"] != false {
				t.Fatal("faulted standby was consumed")
			}
			w.p.mu.Lock()
			retry := w.p.retry[frontKey(w.cfg)]
			w.p.mu.Unlock()
			if time.Until(retry) < 30*time.Second {
				t.Fatal("missing idle failure backoff")
			}
		})
	}
}

func TestPAFrontWarmConcurrentDoubleRequest(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	e := w.ready(t)
	// Hold replenishment past both claims. Neither request may wait for it.
	w.p.mu.Lock()
	w.p.retry[frontKey(w.cfg)] = time.Now().Add(time.Minute)
	w.p.mu.Unlock()
	requests := []parequest.Request{w.request(t, "parallel-one"), w.request(t, "parallel-two")}
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, req := range requests {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_ = w.f.turn(t.Context(), req, "private parallel prompt", pafront.Grant{}, w.cfg)
		}()
	}
	close(start)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("parallel requests waited for warming")
	}
	entries := w.telemetry(t, 2)
	hits := 0
	for _, entry := range entries {
		if entry["warm_hit"] == true {
			hits++
		}
	}
	if hits != 1 {
		t.Fatalf("want exactly one warm hit, got %d", hits)
	}
	awaitFrontDone(t, e)
}

func TestPAFrontWarmIdleTTLReclaimsResources(t *testing.T) {
	w := newWarmFixture(t, 150*time.Millisecond)
	e := w.ready(t)
	transport := frontTransport(t, e.slot)
	awaitFrontDone(t, e)
	assertFrontGone(t, e.slot, transport)
	// Reconciliation cannot undo idle expiry and retain RAM indefinitely.
	w.p.refresh()
	w.p.mu.Lock()
	count := len(w.p.ready)
	w.p.mu.Unlock()
	if count != 0 {
		t.Fatal("idle expiry immediately rearmed a warmer")
	}
}

func TestPAFrontWarmConfigDisableSwitchAndDeleteInvalidation(t *testing.T) {
	for _, mode := range []string{"disable", "switch", "model", "agent_config", "delete"} {
		t.Run(mode, func(t *testing.T) {
			w := newWarmFixture(t, time.Minute)
			e := w.ready(t)
			transport := frontTransport(t, e.slot)
			switch mode {
			case "disable":
				_, err := w.f.engine.UpdateBot(t.Context(), w.h.botPA.ID, pa.UpdateBotRequest{FrontOptions: pa.FrontOptions{PAFrontMode: json.RawMessage(`"off"`)}})
				if err != nil {
					t.Fatal(err)
				}
			case "switch":
				w.h.exec(`UPDATE pa_bots SET agent_id=NULL WHERE id=?`, w.h.botPA.ID)
				w.p.signal()
			case "model":
				_, err := w.f.engine.UpdateBot(t.Context(), w.h.botPA.ID, pa.UpdateBotRequest{FrontOptions: pa.FrontOptions{Front: json.RawMessage(`{"model":"haiku","effort":"high"}`)}})
				if err != nil {
					t.Fatal(err)
				}
			case "agent_config":
				w.h.exec(`UPDATE agents SET config_json='{"model":"changed"}' WHERE id=?`, w.cfg.AgentID)
				w.p.signal()
			case "delete":
				if err := w.f.engine.DeleteBot(t.Context(), w.h.botPA.ID); err != nil {
					t.Fatal(err)
				}
			}
			awaitFrontDone(t, e)
			assertFrontGone(t, e.slot, transport)
			if slot, release := w.p.claim(t.Context(), w.cfg); slot != nil {
				release()
				if slot == e.slot {
					t.Fatal("old settings claimed a stale standby")
				}
			}
		})
	}
}

func TestPAFrontWarmShutdownReadyClaimedAndInFlight(t *testing.T) {
	for _, mode := range []string{"ready", "claimed", "warming", "context_cancel"} {
		t.Run(mode, func(t *testing.T) {
			w := newWarmFixture(t, time.Minute)
			e := w.ready(t)
			transport := frontTransport(t, e.slot)
			var release func()
			if mode == "claimed" {
				var slot *frontSlot
				slot, release = w.p.claim(t.Context(), w.cfg)
				if slot == nil {
					t.Fatal("claim failed")
				}
			}
			var warmingDir string
			var warmingPID int
			if mode == "warming" {
				e.cancel()
				awaitFrontDone(t, e)
				warmingDir, warmingPID = w.holdWarmer(t)
			}
			if mode == "context_cancel" {
				w.p.cancel()
			}
			w.f.Close()
			if warmingDir != "" {
				if _, err := os.Stat(warmingDir); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("in-flight directory leaked")
				}
				if frontTestProcessAlive(warmingPID) {
					t.Fatal("in-flight process leaked")
				}
			}
			if release != nil {
				release()
			}
			awaitFrontDone(t, e)
			assertFrontGone(t, e.slot, transport)
			w.p.mu.Lock()
			all, ready := len(w.p.all), len(w.p.ready)
			w.p.mu.Unlock()
			if all != 0 || ready != 0 {
				t.Fatalf("shutdown retained entries: all=%d ready=%d", all, ready)
			}
			select {
			case <-w.p.watchDone:
			default:
				t.Fatal("shutdown watcher leaked")
			}
		})
	}
}

func TestPAFrontLatencyTelemetryContainsNoSecrets(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	e := w.ready(t)
	transport := frontTransport(t, e.slot)
	secretPrompt := "Private payroll transfer 773311; Bearer private-owner-token"
	req := w.request(t, "latency-privacy")
	_ = w.f.turn(t.Context(), req, secretPrompt, pafront.Grant{}, w.cfg)
	entries := w.telemetry(t, 1)
	for _, key := range []string{"warm_hit", "spawn_ms", "init_ms", "session_create_ms", "resolve_opts_ms", "turn_start_ms", "ack_ms", "total_ms"} {
		if _, ok := entries[0][key]; !ok {
			t.Fatalf("missing telemetry field %s", key)
		}
	}
	raw := w.logs.String()
	for _, secret := range []string{secretPrompt, "773311", "Bearer ", "gian_mcp_v1.", transport.Headers["Authorization"], "On it."} {
		if strings.Contains(raw, secret) {
			t.Fatal("sensitive data leaked into latency logs")
		}
	}
}

// Keep process checking explicit for tests that hold an initialization RPC.
func frontTestProcessAlive(pid int) bool {
	proc, err := os.FindProcess(pid)
	return err == nil && proc.Signal(syscall.Signal(0)) == nil
}

func (w *warmFixture) holdWarmer(t *testing.T) (string, int) {
	t.Helper()
	// Restart the fixture pool so a reconciliation tick cannot finish a new
	// standby before the test installs its initialization barrier.
	w.p.Close()
	if err := os.WriteFile(filepath.Join(w.h.root, "hold-next"), []byte("hold initialization"), 0600); err != nil {
		t.Fatal(err)
	}
	w.p = newFrontPool(context.Background(), w.f, time.Minute, 20*time.Millisecond, time.Minute)
	w.f.pool = w.p
	w.p.start()
	var dir string
	w.h.eventually("a blocked initialization RPC", func() bool {
		raw, _ := os.ReadFile(filepath.Join(w.h.root, "spawn-paths"))
		for _, path := range strings.Fields(string(raw)) {
			if _, err := os.Stat(filepath.Join(path, "initializing")); err == nil {
				dir = path
				return true
			}
		}
		return false
	})
	raw, err := os.ReadFile(filepath.Join(dir, "pid"))
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(string(raw))
	if err != nil {
		t.Fatal(err)
	}
	return dir, pid
}

func TestPAFrontWarmPendingNeverBlocksColdTurn(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	e := w.ready(t)
	e.cancel()
	awaitFrontDone(t, e)
	dir, pid := w.holdWarmer(t)
	req := w.request(t, "pending-cold")
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	_ = w.f.turn(ctx, req, "private prompt during warm-up", pafront.Grant{}, w.cfg)
	if w.telemetry(t, 1)[0]["warm_hit"] != false || ctx.Err() != nil {
		t.Fatal("cold request waited for in-flight warm-up")
	}
	w.f.Close()
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) || frontTestProcessAlive(pid) {
		t.Fatal("blocked warmer leaked resources")
	}
}

func TestPAFrontWarmFingerprintMismatchFallsBack(t *testing.T) {
	w := newWarmFixture(t, time.Minute)
	e := w.ready(t)
	transport := frontTransport(t, e.slot)
	w.h.exec(`UPDATE agents SET config_json='{"model":"changed"}' WHERE id=?`, w.cfg.AgentID)
	slot, release := w.p.claim(t.Context(), w.cfg)
	if slot != nil {
		release()
		t.Fatal("claim accepted a changed launch fingerprint")
	}
	awaitFrontDone(t, e)
	assertFrontGone(t, e.slot, transport)
}

func TestPAFrontFailureLogsExcludeArbitraryDiagnostics(t *testing.T) {
	logs := &frontLogBuffer{}
	f := &paFront{logger: slog.New(slog.NewJSONHandler(logs, nil))}
	secret := "hi; private reply fragment; Bearer credential; gian_mcp_v1.fixture.token"
	f.logFailure(parequest.Request{ID: "private-error", BotID: "bot"}, "claude", "turn_start", errors.New(secret), "hi")
	raw := logs.String()
	for _, value := range []string{"private reply fragment", "Bearer", "credential", "gian_mcp_v1.", "hi;"} {
		if strings.Contains(raw, value) {
			t.Fatal("arbitrary diagnostics leaked into a failure log")
		}
	}
}
