package terminal

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

const (
	defaultRingBufferBytes = 1024 * 1024
	maxOutputChunkBytes    = 64 * 1024
	closeGraceTimeout      = 1500 * time.Millisecond
)

type ringBuffer struct {
	mu     sync.Mutex
	chunks [][]byte
	size   int
	cap    int
}

func newRingBuffer(cap int) *ringBuffer {
	if cap <= 0 {
		cap = defaultRingBufferBytes
	}
	return &ringBuffer{cap: cap}
}

func (r *ringBuffer) push(data []byte) {
	if len(data) == 0 {
		return
	}
	buf := make([]byte, len(data))
	copy(buf, data)
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(buf) >= r.cap {
		r.chunks = [][]byte{buf[len(buf)-r.cap:]}
		r.size = r.cap
		return
	}
	r.chunks = append(r.chunks, buf)
	r.size += len(buf)
	for r.size > r.cap && len(r.chunks) > 0 {
		overflow := r.size - r.cap
		head := r.chunks[0]
		if len(head) <= overflow {
			r.chunks = r.chunks[1:]
			r.size -= len(head)
		} else {
			r.chunks[0] = head[overflow:]
			r.size -= overflow
		}
	}
}

func (r *ringBuffer) snapshotBase64() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.chunks))
	for _, c := range r.chunks {
		out = append(out, base64.StdEncoding.EncodeToString(c))
	}
	return out
}

type ptySession struct {
	termID string
	master *os.File
	cmd    *exec.Cmd
	pid    int
	ring   *ringBuffer

	mu         sync.Mutex
	cols       int
	rows       int
	exited     bool
	exitCode   *int
	exitSignal *string
	closed     bool

	done   chan struct{}
	readWG sync.WaitGroup
}

// Manager owns interactive workbench PTY sessions exposed over WebSocket `term:*` commands.
type Manager struct {
	hub *ws.Hub

	mu           sync.Mutex
	terms        map[string]*ptySession
	busy         map[string]chan struct{}
	drained      chan struct{}
	resolveLogin func(context.Context, string, string) (*exec.Cmd, error)
}

// NewManager creates a Workbench PTY Manager broadcasting output/exit frames to hub.
func NewManager(hub *ws.Hub) *Manager {
	return &Manager{
		hub:   hub,
		terms: make(map[string]*ptySession),
		busy:  make(map[string]chan struct{}),
	}
}

// SetAgentLoginResolver binds the Host's saved-agent lookup before serving requests.
func (m *Manager) SetAgentLoginResolver(resolve func(context.Context, string, string) (*exec.Cmd, error)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.resolveLogin = resolve
}

// SpawnOptions configures a new PTY terminal instance.
type SpawnOptions struct {
	TermID string
	CWD    string
	Cols   int
	Rows   int
	Shell  string
}

// ReplaySnapshot represents the current buffered state of a terminal.
type ReplaySnapshot struct {
	Chunks []string
	Alive  bool
	Code   *int
	Signal *string
}

func resolveShell(override string) string {
	candidates := []string{
		strings.TrimSpace(override),
		strings.TrimSpace(os.Getenv("SHELL")),
		"/bin/zsh",
		"/bin/bash",
		"/bin/sh",
	}
	for _, c := range candidates {
		if c == "" || !filepath.IsAbs(c) {
			continue
		}
		if info, err := os.Stat(c); err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			return c
		}
	}
	return "/bin/sh"
}

func resolveCWD(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" && filepath.IsAbs(trimmed) {
		if info, err := os.Stat(trimmed); err == nil && info.IsDir() {
			return trimmed
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return "/"
}

func buildTerminalEnv() []string {
	base := os.Environ()
	out := make([]string, 0, len(base)+2)
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		// Never leak Host internal auth/control tokens into interactive user shells.
		if strings.HasPrefix(k, "GIAN_DESKTOP_") || strings.HasPrefix(k, "GIAN_AUTH_") ||
			strings.HasPrefix(k, "GIAN_HOST_BINDING_") || k == "GIAN_TOOL_TOKEN" ||
			k == "TERM" || k == "COLORTERM" {
			continue
		}
		out = append(out, kv)
	}
	out = append(out, "TERM=xterm-256color", "COLORTERM=truecolor")
	return out
}

// Serialize changes to a tab, including the time spent draining its old
// session. Never hold the manager lock across a process start or wait.
func (m *Manager) beginChange(id string) (*ptySession, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for m.drained == nil {
		if done := m.busy[id]; done != nil {
			m.mu.Unlock()
			<-done
			m.mu.Lock()
			continue
		}
		m.busy[id] = make(chan struct{})
		prev := m.terms[id]
		delete(m.terms, id)
		return prev, true
	}
	return nil, false
}

func (m *Manager) endChange(id string) {
	m.mu.Lock()
	close(m.busy[id])
	delete(m.busy, id)
	m.mu.Unlock()
}

// Spawn starts (or restarts) a PTY shell for opts.TermID.
func (m *Manager) Spawn(opts SpawnOptions) (ReplaySnapshot, error) {
	return m.spawn(opts, nil)
}

func (m *Manager) spawn(opts SpawnOptions, cmd *exec.Cmd) (ReplaySnapshot, error) {
	termID := strings.TrimSpace(opts.TermID)
	if termID == "" || len(termID) > 128 || strings.ContainsRune(termID, 0) {
		return ReplaySnapshot{}, &ws.CommandError{Code: "invalid_argument", Message: "term_id is required"}
	}
	if strings.HasPrefix(opts.CWD, "gian-remote://") {
		return ReplaySnapshot{}, &ws.CommandError{Code: "REMOTE_CAPABILITY_DENIED", Message: "A terminal is not available for sessions running on another Gian."}
	}

	prev, ok := m.beginChange(termID)
	if !ok {
		return ReplaySnapshot{}, &ws.CommandError{Code: "shutting_down", Message: "terminal manager is closed"}
	}
	defer m.endChange(termID)
	if prev != nil {
		m.terminateSession(prev)
		m.mu.Lock()
		closing := m.drained != nil
		m.mu.Unlock()
		if closing {
			return ReplaySnapshot{}, &ws.CommandError{Code: "shutting_down", Message: "terminal manager is closed"}
		}
	}

	cols := opts.Cols
	if cols <= 0 {
		cols = 80
	}
	rows := opts.Rows
	if rows <= 0 {
		rows = 24
	}
	if cmd == nil {
		shell := resolveShell(opts.Shell)
		var args []string
		switch filepath.Base(shell) {
		case "zsh", "bash", "fish":
			args = []string{"-l"}
		}
		cmd = exec.Command(shell, args...)
		cmd.Dir = resolveCWD(opts.CWD)
		cmd.Env = buildTerminalEnv()
	} else {
		cmd.Env = append(config.SanitizeChildEnv(buildTerminalEnv()), cmd.Env...)
	}

	master, slave, err := openPTY(cols, rows)
	if err != nil {
		return ReplaySnapshot{}, err
	}

	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}

	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return ReplaySnapshot{}, fmt.Errorf("spawn terminal process %q: %w", cmd.Path, err)
	}
	_ = slave.Close()

	sess := &ptySession{
		termID: termID,
		master: master,
		cmd:    cmd,
		pid:    cmd.Process.Pid,
		ring:   newRingBuffer(defaultRingBufferBytes),
		cols:   cols,
		rows:   rows,
		done:   make(chan struct{}),
	}

	m.mu.Lock()
	if m.drained != nil {
		m.mu.Unlock()
		// Start succeeded, so Wait must run even for an unpublished session.
		sess.closed = true
		go m.waitLoop(sess)
		m.terminateSession(sess)
		return ReplaySnapshot{}, &ws.CommandError{Code: "shutting_down", Message: "terminal manager is closed"}
	}
	sess.readWG.Add(1)
	go m.readLoop(sess)
	go m.waitLoop(sess)
	m.terms[termID] = sess
	m.mu.Unlock()

	return ReplaySnapshot{
		Chunks: []string{},
		Alive:  true,
	}, nil
}

func (m *Manager) readLoop(sess *ptySession) {
	defer sess.readWG.Done()
	buf := make([]byte, maxOutputChunkBytes)
	for {
		n, err := sess.master.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			sess.ring.push(chunk)
			if m.hub != nil {
				m.hub.Broadcast(ws.OutboundMessage{
					Type: "term:output",
					Payload: map[string]any{
						"type":    "term:output",
						"term_id": sess.termID,
						"data":    base64.StdEncoding.EncodeToString(chunk),
					},
				})
			}
		}
		if err != nil {
			return
		}
	}
}

func (m *Manager) waitLoop(sess *ptySession) {
	err := sess.cmd.Wait()
	var code *int
	var sig *string
	if err == nil {
		z := 0
		code = &z
	} else {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if st, ok := exitErr.Sys().(syscall.WaitStatus); ok {
				if st.Signaled() {
					s := st.Signal().String()
					sig = &s
				} else {
					c := st.ExitStatus()
					code = &c
				}
			} else {
				c := exitErr.ExitCode()
				code = &c
			}
		} else {
			c := 1
			code = &c
		}
	}

	// Ensure master is closed so readLoop exits cleanly after process exit.
	sess.mu.Lock()
	sess.exited = true
	sess.exitCode = code
	sess.exitSignal = sig
	wasClosed := sess.closed
	sess.closed = true
	sess.mu.Unlock()

	_ = sess.master.Close()
	sess.readWG.Wait()
	close(sess.done)

	if !wasClosed && m.hub != nil {
		m.hub.Broadcast(ws.OutboundMessage{
			Type: "term:exited",
			Payload: map[string]any{
				"type":    "term:exited",
				"term_id": sess.termID,
				"code":    code,
				"signal":  sig,
			},
		})
	}
}

// WriteBase64 writes base64-encoded user keystrokes/bytes to the PTY master.
func (m *Manager) WriteBase64(termID, encoded string) error {
	sess := m.get(termID)
	if sess == nil {
		return nil
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		// Tolerate raw UTF-8 input if a caller sends unencoded text.
		raw = []byte(encoded)
	}
	if len(raw) == 0 {
		return nil
	}
	sess.mu.Lock()
	closed := sess.closed || sess.exited
	sess.mu.Unlock()
	if closed {
		return nil
	}
	_, err = sess.master.Write(raw)
	if errors.Is(err, io.ErrClosedPipe) || errors.Is(err, os.ErrClosed) {
		return nil
	}
	return err
}

// Resize updates the PTY window size (TIOCSWINSZ).
func (m *Manager) Resize(termID string, cols, rows int) error {
	sess := m.get(termID)
	if sess == nil {
		return nil
	}
	sess.mu.Lock()
	if sess.closed || sess.exited {
		sess.mu.Unlock()
		return nil
	}
	sess.cols = cols
	sess.rows = rows
	sess.mu.Unlock()
	err := resizePTY(sess.master, cols, rows)
	if errors.Is(err, os.ErrClosed) {
		return nil
	}
	return err
}

// Replay returns the buffered output chunks and current liveness of termID.
func (m *Manager) Replay(termID string) ReplaySnapshot {
	sess := m.get(termID)
	if sess == nil {
		return ReplaySnapshot{
			Chunks: []string{},
			Alive:  false,
		}
	}
	sess.mu.Lock()
	alive := !sess.exited && !sess.closed
	code := sess.exitCode
	sig := sess.exitSignal
	sess.mu.Unlock()
	return ReplaySnapshot{
		Chunks: sess.ring.snapshotBase64(),
		Alive:  alive,
		Code:   code,
		Signal: sig,
	}
}

// Kill terminates a single terminal process group cleanly and waits for exit.
func (m *Manager) Kill(termID string) {
	sess, ok := m.beginChange(termID)
	if !ok {
		return
	}
	defer m.endChange(termID)
	if sess != nil {
		m.terminateSession(sess)
	}
}

// Close tears down all active PTY sessions cleanly (SIGHUP -> grace -> SIGKILL -pgid).
func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	if m.drained == nil {
		m.drained = make(chan struct{})
		var wg sync.WaitGroup
		for id, s := range m.terms {
			delete(m.terms, id)
			wg.Go(func() { m.terminateSession(s) })
		}
		for _, change := range m.busy {
			wg.Go(func() { <-change })
		}
		go func() {
			wg.Wait()
			close(m.drained)
		}()
	}
	done := m.drained
	m.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) terminateSession(sess *ptySession) {
	sess.mu.Lock()
	alreadyExited := sess.exited
	sess.closed = true
	pid := sess.pid
	sess.mu.Unlock()

	if alreadyExited || pid <= 1 {
		<-sess.done
		return
	}
	// Job control can put the foreground command in its own process group.
	// Capture it before hanging up the master.
	groups := []int{pid}
	if fg := foregroundGroup(sess.master); fg > 1 && fg != pid {
		groups = append(groups, fg)
	}
	_ = sess.master.Close()
	for _, group := range groups {
		_ = syscall.Kill(-group, syscall.SIGHUP)
	}
	// The shell can exit while a child ignores SIGHUP. Retire groups as
	// soon as they disappear rather than signaling stale IDs after grace.
	deadline := time.Now().Add(closeGraceTimeout)
	for len(groups) > 0 {
		alive := groups[:0]
		for _, group := range groups {
			if syscall.Kill(-group, 0) == nil {
				alive = append(alive, group)
			}
		}
		groups = alive
		if time.Now().After(deadline) {
			for _, group := range groups {
				_ = syscall.Kill(-group, syscall.SIGKILL)
			}
			break
		}
		if len(groups) > 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	<-sess.done
}

func (m *Manager) get(termID string) *ptySession {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.terms[termID]
}

// Decode targeted frames separately: no shell, cwd, executable, environment
// or argument overrides are part of an agent login.
func (m *Manager) loginCommand(ctx context.Context, raw json.RawMessage) (*exec.Cmd, error) {
	var frame struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
		TermID    string `json:"term_id"`
		Cols      int    `json:"cols"`
		Rows      int    `json:"rows"`
		Target    *struct {
			Kind    string       `json:"kind"`
			AgentID string       `json:"agent_id"`
			Action  string       `json:"action"`
			Variant loginVariant `json:"variant"`
		} `json:"target"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&frame); err != nil || decoder.Decode(new(any)) != io.EOF || frame.Target == nil || frame.Target.Kind != "agent_cli" ||
		frame.Target.Action != "login" || proxy.ValidateAgentID(frame.Target.AgentID) != nil {
		return nil, &ws.CommandError{Status: 400, Code: "TERMINAL_TARGET_INVALID", Message: "Expected an agent_cli login target without overrides."}
	}
	return m.resolveLoginCommand(ctx, frame.Target.AgentID, frame.Target.Variant.value)
}

func (m *Manager) resolveLoginCommand(ctx context.Context, agentID, variant string) (*exec.Cmd, error) {
	m.mu.Lock()
	resolve := m.resolveLogin
	m.mu.Unlock()
	if resolve == nil {
		return nil, &ws.CommandError{Code: "AGENT_LOGIN_UNAVAILABLE", Message: "Agent login is unavailable."}
	}
	cmd, err := resolve(ctx, agentID, variant)
	if err == nil && cmd == nil {
		return nil, &ws.CommandError{Code: "AGENT_LOGIN_UNAVAILABLE", Message: "Agent login command is unavailable."}
	}
	return cmd, err
}

// RegisterWSCommands mounts all `term:*` WebSocket commands (`term:spawn`, `term:open`,
// `term:input`, `term:resize`, `term:replay-request`, `term:close`) onto hub.
func (m *Manager) RegisterWSCommands(hub *ws.Hub) {
	if hub == nil {
		return
	}
	spawnHandler := func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var msg struct {
			TermID string          `json:"term_id"`
			CWD    string          `json:"cwd"`
			Cols   int             `json:"cols"`
			Rows   int             `json:"rows"`
			Shell  string          `json:"shell"`
			Target json.RawMessage `json:"target"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			return nil, &ws.CommandError{Code: "invalid_json", Message: "invalid term spawn payload"}
		}
		var cmd *exec.Cmd
		if msg.Target != nil {
			var err error
			cmd, err = m.loginCommand(ctx, raw)
			if err != nil {
				return nil, err
			}
		}
		snap, err := m.spawn(SpawnOptions{
			TermID: msg.TermID,
			CWD:    msg.CWD,
			Cols:   msg.Cols,
			Rows:   msg.Rows,
			Shell:  msg.Shell,
		}, cmd)
		if err != nil {
			return nil, err
		}
		if client != nil {
			client.Send(ws.OutboundMessage{
				Type: "term:replay",
				Payload: map[string]any{
					"type":    "term:replay",
					"term_id": msg.TermID,
					"chunks":  snap.Chunks,
					"alive":   snap.Alive,
					"code":    snap.Code,
					"signal":  snap.Signal,
				},
			})
		}
		return map[string]any{
			"term_id": msg.TermID,
			"alive":   snap.Alive,
		}, nil
	}

	hub.RegisterCommand("term:spawn", true, spawnHandler)
	hub.RegisterCommand("term:open", true, spawnHandler)

	hub.RegisterCommand("term:input", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var msg struct {
			TermID string `json:"term_id"`
			Data   string `json:"data"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			return nil, &ws.CommandError{Code: "invalid_json", Message: "invalid term:input payload"}
		}
		if err := m.WriteBase64(msg.TermID, msg.Data); err != nil {
			return nil, err
		}
		return nil, nil
	})

	hub.RegisterCommand("term:resize", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var msg struct {
			TermID string `json:"term_id"`
			Cols   int    `json:"cols"`
			Rows   int    `json:"rows"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			return nil, &ws.CommandError{Code: "invalid_json", Message: "invalid term:resize payload"}
		}
		if err := m.Resize(msg.TermID, msg.Cols, msg.Rows); err != nil {
			return nil, err
		}
		return nil, nil
	})

	hub.RegisterCommand("term:replay-request", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var msg struct {
			TermID string `json:"term_id"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			return nil, &ws.CommandError{Code: "invalid_json", Message: "invalid term:replay-request payload"}
		}
		snap := m.Replay(msg.TermID)
		if client != nil {
			client.Send(ws.OutboundMessage{
				Type: "term:replay",
				Payload: map[string]any{
					"type":    "term:replay",
					"term_id": msg.TermID,
					"chunks":  snap.Chunks,
					"alive":   snap.Alive,
					"code":    snap.Code,
					"signal":  snap.Signal,
				},
			})
		}
		return nil, nil
	})

	hub.RegisterCommand("term:close", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var msg struct {
			TermID string `json:"term_id"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			return nil, &ws.CommandError{Code: "invalid_json", Message: "invalid term:close payload"}
		}
		m.Kill(msg.TermID)
		return map[string]any{"term_id": msg.TermID, "closed": true}, nil
	})
}
