//go:build darwin || linux

package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptrace"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/gorilla/websocket"
)

const chaosToken = "isolated-desktop"
const rooms = "/api/im/conversations"

type chaosHost struct {
	addr, dir, token string
	client           *http.Client
	trace            *httptrace.ClientTrace
	cmd              *exec.Cmd
	done             chan struct{}
	log              bytes.Buffer
}

func TestE2EChaos(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "gian-host")
	build := exec.Command("go", "build", "-race", "-tags", "sqlite_fts5,gian_test_keychain", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	t.Run("ColdStart", func(t *testing.T) {
		h := bootChaos(t, bin, t.TempDir())
		c := h.subscribe(t)
		defer c.Close()
		h.call(t, rooms, `{"name":"cold-start"}`, "", 201, nil)
		info, err := os.Stat(filepath.Join(h.dir, "gian-v2.db-wal"))
		chaosCheck(t, err)
		if info.Size() <= 32 {
			t.Fatal("no WAL frames before shutdown")
		}
		h.stop(t, syscall.SIGTERM)
	})
	t.Run("Boundary", func(t *testing.T) {
		h := bootChaos(t, bin, t.TempDir())
		for _, path := range []string{rooms, "/api/bots", "/api/connectors", "/api/schedules", "/ws"} {
			for _, tc := range []struct {
				token, origin string
				want          int
			}{
				{"", h.origin(), 401}, {"wrong", h.origin(), 401}, {chaosToken, "not-an-origin", 403}, {chaosToken, h.origin(), 200},
			} {
				if path == "/ws" {
					if tc.want == 200 {
						continue
					}
					c, res, err := h.dial(tc.token, tc.origin)
					if c != nil {
						c.Close()
					}
					if res != nil {
						res.Body.Close()
					}
					if err == nil || res == nil || res.StatusCode != tc.want {
						t.Errorf("WS boundary: want %d, got %v %v", tc.want, res, err)
					}
					continue
				}
				status, _, err := h.request(path, "", "", tc.token, tc.origin)
				if err != nil || status != tc.want {
					t.Errorf("GET %s: want %d, got %d (%v)", path, tc.want, status, err)
				}
			}
		}
		c, _, err := h.dial(chaosToken, h.origin())
		chaosCheck(t, err)
		defer c.Close()
		chaosCheck(t, c.SetReadDeadline(time.Now().Add(2*time.Second)))
		chaosCheck(t, c.WriteJSON(map[string]string{"type": "auth", "token": "wrong"}))
		if _, _, err = c.ReadMessage(); !websocket.IsCloseError(err, 4001) {
			t.Fatalf("WS token: %v", err)
		}
		h.stop(t, syscall.SIGTERM)
	})
	t.Run("Crash", func(t *testing.T) { crashChaos(t, bin) })
	t.Run("Storm", func(t *testing.T) { stormChaos(t, bin) })
	for _, n := range []int{1, 2} {
		t.Run(fmt.Sprintf("UpgradeFrom%04d", n), func(t *testing.T) { upgradeChaos(t, bin, n) })
	}
}

func chaosCheck(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func bootChaos(t *testing.T, bin, dir string) *chaosHost {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	chaosCheck(t, err)
	addr := ln.Addr().String()
	chaosCheck(t, ln.Close())
	jar, err := cookiejar.New(nil)
	chaosCheck(t, err)
	h := &chaosHost{addr: addr, dir: dir, client: &http.Client{Jar: jar, Transport: &http.Transport{}, Timeout: 3 * time.Second}, done: make(chan struct{})}
	cmd := exec.Command(bin)
	h.cmd = cmd
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = []string{
		"GIAN_HOME=" + dir, "GIAN_DATA_DIR=" + dir, "GIAN_HOST=127.0.0.1", "GIAN_PORT=" + strings.Split(addr, ":")[1],
		"GIAN_DISABLE_AUTO_LEGACY_IMPORT=1", "GIAN_CATALOG_AUTO_SYNC=0", "GIAN_DESKTOP_TOKEN=" + chaosToken,
		"GIAN_AUTH_REQUIRED=true", "GIAN_AUTH_USERNAME=owner", "GIAN_AUTH_PASSWORD=isolated-password",
		"TMPDIR=" + dir, "GORACE=atexit_sleep_ms=0 halt_on_error=1",
	}
	cmd.Stdout, cmd.Stderr = &h.log, &h.log
	chaosCheck(t, cmd.Start())
	go func() { _ = cmd.Wait(); close(h.done) }()
	t.Cleanup(func() {
		h.client.CloseIdleConnections()
		select {
		case <-h.done:
		default:
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-h.done
		}
		if t.Failed() {
			t.Log(h.log.String())
		}
	})
	for until := time.Now().Add(8 * time.Second); ; {
		status, data, err := h.request("/health", "", "", chaosToken, h.origin())
		if err == nil && status == 200 {
			var health struct{ OK bool }
			chaosCheck(t, json.Unmarshal(data, &health))
			if !health.OK {
				t.Fatal("not healthy")
			}
			break
		}
		if time.Now().After(until) {
			t.Fatalf("startup: %d %v", status, err)
		}
		select {
		case <-h.done:
			t.Fatal("host exited before ready")
		case <-time.After(10 * time.Millisecond):
		}
	}
	h.call(t, "/api/auth/login", `{"username":"owner","password":"isolated-password"}`, "", 200, nil)
	var token struct{ Token string }
	h.call(t, "/api/auth/ws-token", "", "", 200, &token)
	h.token = token.Token
	return h
}

func (h *chaosHost) stop(t *testing.T, sig syscall.Signal) {
	t.Helper()
	chaosCheck(t, h.cmd.Process.Signal(sig))
	select {
	case <-h.done:
	case <-time.After(5 * time.Second):
		t.Fatal("shutdown timed out")
	}
	state := h.cmd.ProcessState
	if sig == syscall.SIGTERM && !state.Success() || sig == syscall.SIGKILL && state.Sys().(syscall.WaitStatus).Signal() != sig {
		t.Fatalf("unexpected exit: %v", state)
	}
	if err := syscall.Kill(-h.cmd.Process.Pid, 0); err != syscall.ESRCH {
		_ = syscall.Kill(-h.cmd.Process.Pid, syscall.SIGKILL)
		t.Fatalf("process group survived: %v", err)
	}
	if c, err := net.DialTimeout("tcp", h.addr, 200*time.Millisecond); err == nil {
		c.Close()
		t.Fatal("listener survived")
	}
	if sig == syscall.SIGTERM {
		files, err := filepath.Glob(filepath.Join(h.dir, "*.db-wal"))
		chaosCheck(t, err)
		for _, f := range files {
			info, err := os.Stat(f)
			chaosCheck(t, err)
			if info.Size() != 0 {
				t.Errorf("WAL %s: %d bytes remain", filepath.Base(f), info.Size())
			}
		}
	}
}

func (h *chaosHost) origin() string { return "http://" + h.addr }
func (h *chaosHost) request(path, body, bot, token, origin string) (int, []byte, error) {
	method := "GET"
	if body != "" {
		method = "POST"
	}
	r, err := http.NewRequest(method, h.origin()+path, strings.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("X-Gian-Desktop-Token", token)
	}
	r.Header.Set("Origin", origin)
	if bot != "" {
		r.Header.Set(contract.HeaderAsBotID, bot)
	}
	if h.trace != nil {
		r = r.WithContext(httptrace.WithClientTrace(r.Context(), h.trace))
	}
	res, err := h.client.Do(r)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	return res.StatusCode, data, err
}
func (h *chaosHost) do(path, body, bot string, want int, out any) error {
	status, data, err := h.request(path, body, bot, chaosToken, h.origin())
	if err != nil {
		return err
	}
	if status != want {
		return fmt.Errorf("%s: expected %d, got %d: %.300s", path, want, status, data)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}
func (h *chaosHost) call(t *testing.T, path, body, bot string, want int, out any) {
	t.Helper()
	chaosCheck(t, h.do(path, body, bot, want, out))
}
func (h *chaosHost) dial(token, origin string) (*websocket.Conn, *http.Response, error) {
	d := websocket.Dialer{HandshakeTimeout: 2 * time.Second}
	headers := http.Header{"Origin": {origin}}
	if token != "" {
		headers.Set("X-Gian-Desktop-Token", token)
	}
	return d.Dial("ws://"+h.addr+"/ws", headers)
}
func (h *chaosHost) subscribe(t *testing.T) *websocket.Conn {
	t.Helper()
	c, _, err := h.dial(chaosToken, h.origin())
	chaosCheck(t, err)
	t.Cleanup(func() { c.Close() })
	chaosCheck(t, c.SetReadDeadline(time.Now().Add(4*time.Second)))
	chaosCheck(t, c.WriteJSON(map[string]string{"type": "auth", "token": h.token}))
	for _, want := range []string{"auth_ok", "state_sync"} {
		var f struct{ Type string }
		chaosCheck(t, c.ReadJSON(&f))
		if f.Type != want {
			t.Fatalf("want %s, got %s", want, f.Type)
		}
	}
	return c
}

func (h *chaosHost) channel(t *testing.T) (string, []string) {
	var bots []string
	for i := range 2 {
		var b struct{ Bot struct{ ID string } }
		h.call(t, "/api/bots", fmt.Sprintf(`{"name":"Chaos%d","agentId":"fixture"}`, i), "", 201, &b)
		bots = append(bots, "bot_"+b.Bot.ID)
	}
	var out struct{ Conversation struct{ ID string } }
	h.call(t, rooms, fmt.Sprintf(`{"name":"chaos","member_ids":[%q,%q]}`, bots[0], bots[1]), "", 201, &out)
	return out.Conversation.ID, bots
}

func (h *chaosHost) send(id, bot, text, root string) (imv2.WireMessage, error) {
	var out struct{ Message imv2.WireMessage }
	err := h.do(rooms+"/"+id+"/messages", fmt.Sprintf(`{"body":%q,"root_id":%q}`, text, root), bot, 201, &out)
	if err == nil && (out.Message.ID == "" || out.Message.Body != text || out.Message.SenderMemberID != bot || out.Message.Seq <= 0 || out.Message.Pending) {
		err = fmt.Errorf("unexpected message response: %+v", out.Message)
	}
	return out.Message, err
}

func chaosDB(t *testing.T, path string) *sql.DB {
	db, err := sql.Open("sqlite3", path+"?_busy_timeout=2000")
	chaosCheck(t, err)
	t.Cleanup(func() { db.Close() })
	return db
}

func seedChaos(t *testing.T, dir string, n int) []string {
	files, err := filepath.Glob("../../internal/storage/sqlite/migrations/*.sql")
	chaosCheck(t, err)
	db := chaosDB(t, filepath.Join(dir, "gian-v2.db"))
	defer db.Close()
	_, err = db.Exec(fmt.Sprintf(`
 PRAGMA application_id=%d;
 CREATE TABLE host_schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 INSERT INTO host_schema_meta VALUES('schema_family','%s');
 CREATE TABLE host_schema_migrations(filename TEXT PRIMARY KEY,applied_at TEXT NOT NULL DEFAULT(datetime('now')));`, sqlite.SchemaApplicationID, sqlite.SchemaFamilyValue))
	chaosCheck(t, err)
	for _, file := range files[:n] {
		ddl, err := os.ReadFile(file)
		chaosCheck(t, err)
		_, err = db.Exec(string(ddl))
		chaosCheck(t, err)
		_, err = db.Exec("INSERT INTO host_schema_migrations(filename) VALUES(?)", filepath.Base(file))
		chaosCheck(t, err)
	}
	_, err = db.Exec(`INSERT INTO agents(id,name,plugin_id,executor,home_path) VALUES('fixture','Fixture','io.gian.antigravity','io.gian.antigravity',?)`, dir)
	chaosCheck(t, err)
	return files
}

// A full-mode WS carries invalidations with process-local revisions, not
// durable offsets. Match live messages by ID; use the IM event log for resume.
type chaosFrame struct {
	Type     string
	Revision int64
	Message  imv2.WireMessage
}

func watchChaos(t *testing.T, c *websocket.Conn) <-chan chaosFrame {
	frames := make(chan chaosFrame, 1024)
	done := make(chan struct{})
	t.Cleanup(func() { close(done); c.Close() })
	go func() {
		defer close(frames)
		for {
			var f chaosFrame
			if c.ReadJSON(&f) != nil {
				return
			}
			if f.Type == "im:changed" || f.Type == "im:message" {
				select {
				case frames <- f:
				case <-done:
					return
				}
			}
		}
	}()
	return frames
}

func deliveredChaos(t *testing.T, frames <-chan chaosFrame, want []imv2.WireMessage) {
	t.Helper()
	expected := map[string]string{}
	for _, m := range want {
		expected[m.ID] = m.Body
	}
	revisions := map[int64]bool{}
	deadline := time.After(4 * time.Second)
	for len(expected) > 0 || len(revisions) < len(want) {
		select {
		case <-deadline:
			t.Fatalf("timed out with %d missing WS messages", len(expected))
		case f, ok := <-frames:
			if !ok {
				t.Fatalf("WS closed with %d undelivered", len(expected))
			}
			if f.Type == "im:message" {
				if body, ok := expected[f.Message.ID]; !ok || body != f.Message.Body {
					t.Fatalf("duplicate or unexpected WS message: %+v", f.Message)
				}
				delete(expected, f.Message.ID)
			} else {
				if f.Revision <= 0 || revisions[f.Revision] {
					t.Fatalf("duplicate WS revision: %d", f.Revision)
				}
				revisions[f.Revision] = true
			}
		}
	}
	// Concurrent publishers can reach the hub out of order.
	var low, high int64
	for r := range revisions {
		if low == 0 || r < low {
			low = r
		}
		high = max(high, r)
	}
	if high-low+1 != int64(len(revisions)) {
		t.Fatalf("WS gap in %d..%d: %d revisions", low, high, len(revisions))
	}
}

type chaosWrite struct {
	msgs []imv2.WireMessage
	err  error
}

func (h *chaosHost) thread(id, bot, label string) chaosWrite {
	root, err := h.send(id, bot, label, "")
	if err != nil {
		return chaosWrite{err: err}
	}
	reply, err := h.send(id, bot, label+" reply", root.ID)
	if err != nil {
		return chaosWrite{err: err}
	}
	for _, p := range []struct {
		suffix string
		seq    int64
	}{{"", root.Seq}, {"/threads/" + root.ID, reply.Seq}} {
		if err := h.do(rooms+"/"+id+p.suffix+"/read", fmt.Sprintf(`{"seq":%d}`, p.seq), "", 200, nil); err != nil {
			return chaosWrite{err: err}
		}
	}
	return chaosWrite{[]imv2.WireMessage{root, reply}, nil}
}

func expectedKillError(err error) bool {
	// net/http's idle connection error is private. Match only the exact
	// transport cause, never text from a failed HTTP response.
	var reqErr *url.Error
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) ||
		errors.Is(err, syscall.EPIPE) ||
		(errors.As(err, &reqErr) && reqErr.Err.Error() == "http: server closed idle connection")
}

func crashChaos(t *testing.T, bin string) {
	dir := t.TempDir()
	seedChaos(t, dir, 1)
	// The IM store honors the file's existing journal mode.
	path := filepath.Join(dir, "im-v2.db")
	db := chaosDB(t, path)
	var mode string
	chaosCheck(t, db.QueryRow("PRAGMA journal_mode=WAL").Scan(&mode))
	if mode != "wal" {
		t.Fatalf("journal: %s", mode)
	}
	chaosCheck(t, db.Close())
	h := bootChaos(t, bin, dir)
	id, bots := h.channel(t)
	var ack []imv2.WireMessage
	var through int64
	for cycle := 1; cycle <= 5; cycle++ {
		frames := watchChaos(t, h.subscribe(t))
		start := len(ack)
		// Hold a competing writer until all eight HTTP requests are on the wire.
		db = chaosDB(t, path)
		db.SetMaxOpenConns(1)
		_, err := db.Exec("BEGIN IMMEDIATE")
		chaosCheck(t, err)
		sent := make(chan struct{}, 8)
		h.trace = &httptrace.ClientTrace{WroteRequest: func(httptrace.WroteRequestInfo) {
			select {
			case sent <- struct{}{}:
			default:
			}
		}}
		results := make(chan chaosWrite, 8)
		for i := range 8 {
			go func() { results <- h.thread(id, bots[i%2], fmt.Sprintf("cycle-%d-%d", cycle, i)) }()
		}
		for range 8 {
			select {
			case <-sent:
			case <-time.After(2 * time.Second):
				t.Fatal("writers stalled")
			}
		}
		_, err = db.Exec("ROLLBACK")
		chaosCheck(t, err)
		chaosCheck(t, db.Close())
		for range 8 {
			result := <-results
			chaosCheck(t, result.err)
			ack = append(ack, result.msgs...)
		}
		h.trace = nil
		deliveredChaos(t, frames, ack[start:])
		// Kill on the first acknowledged burst write, not after draining clients.
		// Collect responses already buffered in TCP even after the process dies.
		for i := range 8 {
			go func() {
				m, err := h.send(id, bots[i%2], fmt.Sprintf("burst-%d-%d", cycle, i), "")
				results <- chaosWrite{[]imv2.WireMessage{m}, err}
			}()
		}
		for i := range 8 {
			result := <-results
			if i == 0 {
				chaosCheck(t, result.err)
				h.stop(t, syscall.SIGKILL)
			}
			if result.err == nil {
				ack = append(ack, result.msgs...)
			} else if !expectedKillError(result.err) {
				t.Fatal(result.err)
			}
		}
		h = bootChaos(t, bin, dir)
		through = h.recovered(t, id, ack, through)
		t.Logf("kill=%d durable=%d/%d cursor_acks=%d through=%d", cycle, len(ack), len(ack), cycle*16, through)
	}
	frames := watchChaos(t, h.subscribe(t))
	m, err := h.send(id, bots[0], "resumed", "")
	chaosCheck(t, err)
	if m.Seq <= through {
		t.Fatalf("sequence regressed: %d <= %d", m.Seq, through)
	}
	deliveredChaos(t, frames, []imv2.WireMessage{m})
	h.stop(t, syscall.SIGTERM)
}

func (h *chaosHost) recovered(t *testing.T, id string, ack []imv2.WireMessage, through int64) int64 {
	// The first directory read must be right without retry or cache warmup.
	var list struct {
		Items []struct {
			ChannelID string
			Unread    *int
		}
	}
	h.call(t, "/api/pa/channels", "", "", 200, &list)
	var unread *int
	for _, item := range list.Items {
		if item.ChannelID == id {
			unread = item.Unread
		}
	}
	if unread == nil {
		t.Fatal("missing unread")
	}
	var main int64
	visible := map[string]int64{}
	// Reconnect has no WS replay verb. Rebuild the client view from timeline
	// and thread pages, including commits whose response never arrived.
	readPage := func(suffix string) {
		var page struct {
			Messages []imv2.WireMessage
			More     bool `json:"has_more"`
		}
		h.call(t, rooms+"/"+id+suffix+"?limit=100", "", "", 200, &page)
		if page.More {
			t.Fatal("fixture exceeds one history page")
		}
		for _, msg := range page.Messages {
			if suffix == "/threads/"+msg.ID {
				continue
			}
			if visible[msg.ID] != 0 || msg.Seq <= 0 {
				t.Fatalf("duplicate/invalid history entry %s", msg.ID)
			}
			visible[msg.ID] = msg.Seq
		}
	}
	readPage("/messages")
	cursors := map[string]int64{}
	for _, m := range ack {
		if m.RootID != nil {
			cursors["/threads/"+*m.RootID] = m.Seq
		}
	}
	for _, m := range ack {
		if cursors["/threads/"+m.ID] > 0 {
			main = max(main, m.Seq)
		}
	}
	cursors[""] = main
	for suffix, want := range cursors {
		if suffix != "" {
			readPage(suffix)
		}
		var out struct {
			Cursor struct{ Seq int64 } `json:"read_cursor"`
		}
		h.call(t, rooms+"/"+id+suffix+"/read", "", "", 200, &out)
		if out.Cursor.Seq != want || want <= 0 {
			t.Fatalf("cursor %q want %d, got %d", suffix, want, out.Cursor.Seq)
		}
	}
	chaosCheck(t, checkChaosDB(t, filepath.Join(h.dir, "gian-v2.db")).Close())
	db := checkChaosDB(t, filepath.Join(h.dir, "im-v2.db"))
	defer db.Close()
	// A commit can beat SIGKILL without its response reaching the client.
	// Include those writes in unread ground truth, but not the ACK denominator.
	var count, total int
	chaosCheck(t, db.QueryRow("SELECT count(*) FROM messages WHERE conv=?", id).Scan(&total))
	if total != len(visible) {
		t.Fatalf("client recovered %d/%d messages", len(visible), total)
	}
	chaosCheck(t, db.QueryRow("SELECT count(*) FROM messages WHERE conv=? AND root_id IS NULL AND sender<>? AND seq>?", id, imv2.DefaultLocalOwnerID, main).Scan(&count))
	if count <= 0 || *unread != count {
		t.Fatalf("first unread=%d, persisted=%d", *unread, count)
	}
	var last, n int64
	chaosCheck(t, db.QueryRow("SELECT max(seq),count(*) FROM events WHERE seq>?", through).Scan(&last, &n))
	if last-through != n {
		t.Fatalf("expected contiguous event log after %d, got %d through %d", through, n, last)
	}
	for _, m := range ack {
		if visible[m.ID] != m.Seq {
			t.Fatalf("missing or renumbered ACK %s", m.ID)
		}
		delete(visible, m.ID)
		var raw []byte
		chaosCheck(t, db.QueryRow("SELECT data FROM messages WHERE id=? AND conv=? AND seq=? AND sender=?", m.ID, id, m.Seq, m.SenderMemberID).Scan(&raw))
		var saved contract.Message
		chaosCheck(t, json.Unmarshal(raw, &saved))
		root := ""
		if m.RootID != nil {
			root = *m.RootID
		}
		if saved.Body != m.Body || saved.RootID != root || saved.Seq != m.Seq || m.Pending || m.Seq <= 0 {
			t.Fatalf("corrupt acknowledgment %s", m.ID)
		}
	}
	return last
}

func checkChaosDB(t *testing.T, path string) *sql.DB {
	db := chaosDB(t, path)
	var result string
	chaosCheck(t, db.QueryRow("PRAGMA integrity_check").Scan(&result))
	if result != "ok" {
		t.Fatal(result)
	}
	return db
}

func (h *chaosHost) usage(t *testing.T) (int, int) {
	pid := strconv.Itoa(h.cmd.Process.Pid)
	if runtime.GOOS == "linux" {
		out, err := exec.Command("ps", "-o", "rss=", "-p", pid).Output()
		chaosCheck(t, err)
		rss, err := strconv.Atoi(strings.TrimSpace(string(out)))
		chaosCheck(t, err)
		files, err := os.ReadDir("/proc/" + pid + "/fd")
		chaosCheck(t, err)
		return len(files), rss
	}
	// macOS ps is setuid and unavailable under sandbox-exec.
	out, err := exec.Command("/usr/bin/footprint", "-f", "bytes", "--noCategories", "-p", pid).Output()
	chaosCheck(t, err)
	_, value, _ := strings.Cut(string(out), "phys_footprint:")
	var size int
	_, err = fmt.Sscan(value, &size)
	chaosCheck(t, err)
	rss := size / 1024
	out, err = exec.Command("/usr/sbin/lsof", "-nP", "-a", "-p", pid, "-d", "0-99999", "-Ff").Output()
	chaosCheck(t, err)
	fd := bytes.Count(out, []byte("\nf"))
	if fd == 0 || rss <= 0 {
		t.Fatalf("invalid resource sample: %d %d", fd, rss)
	}
	return fd, rss
}

func stormChaos(t *testing.T, bin string) {
	dir := t.TempDir()
	seedChaos(t, dir, 1)
	h := bootChaos(t, bin, dir)
	id, bots := h.channel(t)
	baseFD, baseRSS := h.usage(t)
	var latencies []time.Duration
	for round := range 3 {
		var clients []*websocket.Conn
		var readers []<-chan chaosFrame
		for range 20 {
			c := h.subscribe(t)
			clients = append(clients, c)
			readers = append(readers, watchChaos(t, c))
		}
		results := make(chan chaosWrite, 64)
		for worker := range 8 {
			go func() {
				for j := range 8 {
					m, err := h.send(id, bots[worker%2], fmt.Sprintf("storm-%d-%d-%d", round, worker, j), "")
					results <- chaosWrite{[]imv2.WireMessage{m}, err}
				}
			}()
		}
		var messages []imv2.WireMessage
		for i := range 64 {
			r := <-results
			chaosCheck(t, r.err)
			messages = append(messages, r.msgs...)
			if i == 7 {
				for _, c := range clients[:10] {
					chaosCheck(t, c.UnderlyingConn().(*net.TCPConn).SetLinger(0))
					chaosCheck(t, c.Close())
				}
			}
			start := time.Now()
			var health struct{ OK bool }
			h.call(t, "/health", "", "", 200, &health)
			latencies = append(latencies, time.Since(start))
			if !health.OK {
				t.Fatal("unhealthy under load")
			}
		}
		for _, frames := range readers[10:] {
			deliveredChaos(t, frames, messages)
		}
		// Leave the last ten connected during shutdown.
		live := 10
		if round < 2 {
			live = 0
			for _, c := range clients[10:] {
				chaosCheck(t, c.Close())
			}
		}
		h.client.CloseIdleConnections()
		fd, rss := h.usage(t)
		t.Logf("round=%d fd=%d rss_KiB=%d live=%d baseline=%d/%d", round, fd, rss, live, baseFD, baseRSS)
		if fd > baseFD+live+8 || rss > baseRSS+128*1024 {
			t.Fatal("host resource growth exceeded budget")
		}
	}
	slices.Sort(latencies)
	p99 := latencies[(len(latencies)*99+99)/100-1]
	t.Logf("health samples=%d p99=%v", len(latencies), p99)
	if p99 >= 500*time.Millisecond {
		t.Fatal("health latency exceeded budget")
	}
	h.stop(t, syscall.SIGTERM)
}

func upgradeChaos(t *testing.T, bin string, n int) {
	dir := t.TempDir()
	files := seedChaos(t, dir, n)
	path := filepath.Join(dir, "gian-v2.db")
	db := chaosDB(t, path)
	_, err := db.Exec(`
 INSERT INTO sessions(id,agent_id,executor,name,summary) VALUES('archive','fixture','io.gian.antigravity','Old session','Keep this summary');
 INSERT INTO im_members(id,kind,handle,display_name,status,is_local) VALUES('mem_local_owner','human','owner','Owner','active',1);
 INSERT INTO im_conversations(id,kind,name,topic) VALUES('old','channel','history','Before upgrade');
 INSERT INTO im_conversation_members(conversation_id,member_id,role) VALUES('old','mem_local_owner','admin');
 INSERT INTO im_messages(id,conversation_id,sender_member_id,root_id,client_msg_id,body) VALUES
 ('root','old','mem_local_owner',NULL,'first','Original'),('reply','old','mem_local_owner','root','second','Preserve thread');`)
	chaosCheck(t, err)
	chaosCheck(t, db.Close())
	var schema string
	for boot := range 2 {
		h := bootChaos(t, bin, dir)
		db = checkChaosDB(t, path)
		for _, file := range files {
			var count int
			chaosCheck(t, db.QueryRow("SELECT count(*) FROM host_schema_migrations WHERE filename=?", filepath.Base(file)).Scan(&count))
			if count != 1 {
				t.Fatalf("migration %s applied %d times", file, count)
			}
		}
		var rows int
		chaosCheck(t, db.QueryRow(`
 SELECT count(*) FROM agents a JOIN sessions s ON s.agent_id=a.id
 JOIN im_conversations c ON c.id='old' JOIN im_conversation_members cm ON cm.conversation_id=c.id
 JOIN im_members u ON u.id=cm.member_id
 JOIN im_messages m ON m.conversation_id=c.id AND m.sender_member_id=u.id
 WHERE a.id='fixture' AND a.name='Fixture' AND s.id='archive' AND s.name='Old session'
 AND s.summary='Keep this summary' AND c.topic='Before upgrade' AND cm.role='admin' AND u.handle='owner'
 AND ((m.id='root' AND m.root_id IS NULL AND m.body='Original' AND m.client_msg_id='first')
 OR (m.id='reply' AND m.root_id='root' AND m.body='Preserve thread' AND m.client_msg_id='second'))`).Scan(&rows))
		if rows != 2 {
			t.Fatalf("boot %d preserved %d/2 message chains", boot, rows)
		}
		var current string
		chaosCheck(t, db.QueryRow(`SELECT group_concat(name || ':' || coalesce(sql,''),'|') FROM
 (SELECT name,sql FROM sqlite_schema WHERE type IN ('table','index') ORDER BY name)`).Scan(&current))
		if !strings.Contains(current, "idx_im_wakes_state") || boot > 0 && schema != current {
			t.Fatal("missing or unstable upgraded schema")
		}
		schema = current
		chaosCheck(t, db.Close())
		h.stop(t, syscall.SIGTERM)
	}
}
