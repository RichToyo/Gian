package main

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"flag"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

// TestHostProcess is not a test: it is the program itself, for hostProcess.
func TestHostProcess(t *testing.T) {
	if os.Getenv("GIAN_TEST_HOST_PROCESS") == "" {
		return
	}
	os.Args = append(os.Args[:1], flag.Args()...)
	main()
	os.Exit(0)
}

// hostProcess is the program in a process of its own, on the data of an imHost that has ended. The
// tests see it from outside: over HTTP, and in the two databases.
type hostProcess struct {
	*imHost
	cmd *exec.Cmd
	url string
}

func (h *imHost) spawn() *hostProcess {
	h.Helper()
	return h.spawnWithPath("")
}

func (h *imHost) spawnWithPath(env string, args ...string) *hostProcess {
	h.Helper()
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		h.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(free.Addr().String())
	_ = free.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHostProcess$", "--")
	cmd.Args = append(cmd.Args, args...)
	if env != "" {
		cmd.Env = append(cmd.Env, config.EnvPARequestPath+"="+env)
	}
	for key, value := range map[string]string{
		"GIAN_TEST_HOST_PROCESS": "1", "HOME": os.Getenv("HOME"), "PATH": "/usr/bin:/bin", "TMPDIR": os.TempDir(),
		config.EnvDataDir: filepath.Join(h.root, "data"), config.EnvPort: port, config.EnvReleaseVersion: "0.8.4",
		config.EnvHostInstanceID: "im-host", config.EnvBundledProxiesDir: filepath.Join(h.root, "proxies"), config.EnvIMV2Enabled: "1",
	} {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	cmd.Stderr = &lockedWriter{w: h.log}
	out, err := cmd.StdoutPipe()
	if err != nil {
		h.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		h.Fatal(err)
	}
	p := &hostProcess{imHost: h, cmd: cmd}
	h.Cleanup(p.kill)
	lines := bufio.NewScanner(out)
	for lines.Scan() {
		if url, ok := strings.CutPrefix(lines.Text(), "[gian] listening on "); ok {
			p.url = url
			go func() {
				for lines.Scan() {
				}
			}()
			return p
		}
	}
	h.Fatalf("the Host didn't start:\n%s", h.log)
	return nil
}

// kill ends the process at once, wherever it is.
func (p *hostProcess) kill() {
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
}

func (p *hostProcess) call(method, path string, body any) (status int, answer []byte, err error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(method, p.url+path, bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", p.url)
	res, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	var got bytes.Buffer
	_, err = got.ReadFrom(res.Body)
	return res.StatusCode, got.Bytes(), err
}

func (p *hostProcess) send(conv, body string) {
	p.Helper()
	if status, answer, err := p.call("POST", "/api/im/conversations/"+conv+"/messages", map[string]any{"body": body}); err != nil || status != http.StatusCreated {
		p.Fatalf("send: %d %s %v", status, answer, err)
	}
}

func (h *imHost) file(name string) *sql.DB {
	h.Helper()
	db, err := sql.Open("sqlite3", filepath.Join(h.root, "data", name)+"?_txlock=immediate&_busy_timeout=5000")
	if err != nil {
		h.Fatal(err)
	}
	return db
}

// lock keeps the Host from writing to a database, so that it stops right before that.
func (h *imHost) lock(name string) (unlock func()) {
	h.Helper()
	db := h.file(name)
	tx, err := db.Begin()
	if err != nil {
		h.Fatal(err)
	}
	return func() { _ = tx.Rollback(); _ = db.Close() }
}

// read returns the first column of a query, one row per line.
func (h *imHost) read(name, query string, args ...any) string {
	h.Helper()
	db := h.file(name)
	defer db.Close()
	rows, err := db.Query(query, args...)
	if err != nil {
		h.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s sql.NullString
		if err := rows.Scan(&s); err != nil {
			h.Fatal(err)
		}
		out = append(out, s.String)
	}
	return strings.Join(out, "\n")
}

// posts is what the assistant of a conversation wrote there, without what Gian wrote for it.
func (h *imHost) posts(conv string) string {
	h.Helper()
	return h.read("im-v2.db", `SELECT json_extract(data, '$.body') FROM messages WHERE conv = ? AND sender LIKE 'bot_%' AND client_msg_id NOT LIKE 'pa1:%' ORDER BY seq`, conv)
}

func (h *imHost) noticesOf(conv string) string {
	h.Helper()
	return h.read("im-v2.db", `SELECT json_extract(data, '$.body') FROM messages WHERE conv = ? AND client_msg_id LIKE 'pa1:%' ORDER BY seq`, conv)
}

func TestRequestPathStartup(t *testing.T) {
	for _, tc := range []struct {
		name, env, stored string
		args              []string
		enabled           bool
	}{
		{"default", "", "", nil, true},
		{"flag", "true", "true", []string{"--pa-request-path=false"}, false},
		{"env zero", "0", "", nil, false},
		{"env false", "false", "true", []string{"--pa-request-path=true"}, false},
		{"database", "1", "false", []string{"--pa-request-path=true"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newRequestHost(t)
			_, dm := h.assistant("Ada")
			if tc.stored != "" {
				h.exec(`INSERT INTO config (key,value) VALUES (?,?)`, requestPathKey, tc.stored)
			}
			h.quit()
			p := h.spawnWithPath(tc.env, tc.args...)
			status, raw, err := p.call("GET", "/api/pa/settings", nil)
			var settings map[string]any
			if err != nil || status != 200 || json.Unmarshal(raw, &settings) != nil ||
				settings["requestPathEnabled"] != tc.enabled || settings["pa_front_mode"] != "off" || settings["quickReplies"] != false {
				t.Fatalf("settings: %d %s %v", status, raw, err)
			}
			if !tc.enabled {
				status, raw, err = p.call("PUT", "/api/pa/settings", map[string]string{"pa_front_mode": "ack"})
				if err != nil || status != 200 || !strings.Contains(string(raw), `"requestPathEnabled":false`) {
					t.Fatalf("ack bypassed disable switch: %d %s %v", status, raw, err)
				}
			}
			p.send(dm, "q-start")
			p.eventually("ordinary reply", func() bool { return p.posts(dm) == "answer q-start" })
			want := "0"
			if tc.enabled {
				want = "1"
			}
			if got := p.read("gian-v2.db", "SELECT count(*) FROM pa_requests"); got != want {
				t.Fatalf("got %s requests, want %s", got, want)
			}
		})
	}
}

// Gian is killed between message, request, hand-over, answer and post. Every message gets one reply:
// the answer, or a notice whose Retry leads to the answer.
func TestKilledHostRepliesOnce(t *testing.T) {
	h := newRequestHost(t)
	h.exec(`INSERT INTO config (key, value) VALUES (?, 'true')`, requestPathKey)
	state := func(conv, want string) func() bool {
		return func() bool {
			return h.read("gian-v2.db", `SELECT state FROM pa_requests WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1`, conv) == want
		}
	}
	stored := func(conv, sender string) func() bool {
		return func() bool {
			return h.read("im-v2.db", `SELECT COUNT(*) FROM messages WHERE conv = ? AND sender LIKE ?`, conv, sender) != "0"
		}
	}
	steps := []struct {
		name, question string
		kill           func(p *hostProcess, conv, question string)
		notice         string
	}{
		{"stored", "q-stored", func(p *hostProcess, conv, question string) {
			unlock := p.lock("gian-v2.db")
			defer unlock()
			go func() {
				_, _, _ = p.call("POST", "/api/im/conversations/"+conv+"/messages", map[string]any{"body": question})
			}()
			p.eventually("the message", stored(conv, "mem_%"))
			p.kill()
		}, ""},
		{"requested", "q-requested", func(p *hostProcess, conv, question string) {
			p.send(conv, "q-hang")
			p.eventually("the agent to hang", func() bool { return strings.Contains(p.got(), "q-hang") })
			p.send(conv, question)
			p.eventually("the request", state(conv, "received"))
			p.kill()
		}, "I couldn't finish this because Gian was closed"},
		{"handed over", "q-hang-now", func(p *hostProcess, conv, question string) {
			p.send(conv, question)
			p.eventually("the agent to have it", func() bool { return strings.Contains(p.got(), question) })
			p.kill()
		}, "I couldn't finish this because Gian was closed"},
		{"working", "q-hold-now", func(p *hostProcess, conv, question string) {
			p.send(conv, question)
			p.eventually("the agent to work", func() bool {
				// Reservation can precede the proxy reading turn.start. The
				// two-start assertion below requires that first read as well.
				return strings.Contains(p.got(), question) &&
					p.read("gian-v2.db", `SELECT d.state FROM pa_requests r JOIN tool_deliveries d ON d.id = r.s2_delivery_id WHERE r.conversation_id = ?`, conv) == "running"
			})
			p.kill()
		}, "I couldn't finish this because Gian was closed"},
		{"answered", "q-answered", func(p *hostProcess, conv, question string) {
			p.send(conv, "q-hold-"+question)
			p.eventually("the agent to have it", func() bool { return strings.Contains(p.got(), question) })
			unlock := p.lock("im-v2.db")
			defer unlock()
			p.release()
			p.eventually("the answer", state(conv, "posting"))
			p.kill()
		}, ""},
		{"posted", "q-posted", func(p *hostProcess, conv, question string) {
			p.send(conv, "q-hold-"+question)
			p.eventually("the agent to have it", func() bool { return strings.Contains(p.got(), question) })
			unlockIM := p.lock("im-v2.db")
			p.release()
			p.eventually("the answer", state(conv, "posting"))
			unlock := p.lock("gian-v2.db")
			defer unlock()
			unlockIM()
			p.eventually("the post", stored(conv, "bot_%"))
			p.kill()
			if !state(conv, "posting")() {
				p.Fatal("the post was recorded")
			}
		}, ""},
	}
	convs := map[string]string{}
	for _, step := range steps {
		_, convs[step.name] = h.assistant(step.name)
	}
	h.quit()
	p := h.spawn()
	for _, step := range steps {
		conv := convs[step.name]
		_ = os.Remove(filepath.Join(h.root, "agent", "release"))
		step.kill(p, conv, step.question)
		h.release()
		p = h.spawn()
		if step.notice != "" {
			h.eventually(step.name+": the notice", func() bool { return strings.HasPrefix(h.noticesOf(conv), step.notice) })
			id := h.read("gian-v2.db", `SELECT id FROM pa_requests WHERE conversation_id = ? ORDER BY created_at LIMIT 1`, conv)
			if status, answer, err := p.call("POST", "/api/pa/requests/"+id+"/retry", map[string]any{"epoch": 1}); err != nil || status != http.StatusOK {
				t.Fatalf("%s: Retry: %d %s %v", step.name, status, answer, err)
			}
		}
		h.eventually(step.name+": the answer", func() bool {
			return strings.Contains(h.posts(conv), step.question) && h.read("gian-v2.db", `SELECT COUNT(*) FROM pa_requests WHERE state <> 'done'`) == "0"
		})
	}
	h.eventually("all to be done", func() bool {
		return h.read("gian-v2.db", `SELECT COUNT(*) FROM pa_requests WHERE state <> 'done'`) == "0"
	})
	got := h.got()
	p.kill()
	p = h.spawn()
	time.Sleep(700 * time.Millisecond)
	if h.got() != got {
		t.Errorf("after another start the agent got:\n%s\nbefore:\n%s", h.got(), got)
	}
	for _, step := range steps {
		answers, starts, want := strings.Count(h.posts(convs[step.name]), step.question), strings.Count(got, step.question), 1
		if step.notice != "" && step.name != "requested" {
			want = 2 // the owner asked for it
		}
		if answers != 1 || starts != want {
			t.Errorf("%s: %d answers after %d starts, want 1 after %d", step.name, answers, starts, want)
		}
		if n := strings.Count(h.noticesOf(convs[step.name]), "Press Retry"); n > 1 || (n == 1) != (step.notice != "") {
			t.Errorf("%s: notices %q", step.name, h.noticesOf(convs[step.name]))
		}
	}
}
