package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

// Only native desktop operations. No browser, scripts, batches, recording,
// process termination, installers or driver administration.
var cuaAllowed = []string{
	"agent_display",
	"bring_to_front",
	"check_permissions",
	"click",
	"clipboard_read",
	"clipboard_write",
	"double_click",
	"drag",
	"get_cursor_position",
	"get_desktop_state",
	"get_screen_size",
	"get_window_state",
	"hotkey",
	"invoke_menu",
	"launch_app",
	"list_apps",
	"list_windows",
	"move_cursor",
	"parse_visual_regions",
	"press_key",
	"right_click",
	"scroll",
	"set_value",
	"set_window_frame",
	"type_text",
	"verify_state",
	"zoom",
}

var (
	errCUA        = errors.New("Cua Driver unavailable or access denied")
	errCUABusy    = errors.New("Computer Use desktop is currently busy in another session")
	errCUAProvis  = errors.New("provisional credential cannot invoke cua_* tools until session activation completes")
	errCUADenied  = errors.New("cua_* tool is not permitted")
	errCUABadArgs = errors.New("invalid cua_check_permissions arguments")
)

type cuaTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations json.RawMessage `json:"annotations,omitempty"`
}

type cuaBridge struct {
	mu          sync.Mutex
	generation  uint64
	desktopBusy sync.Mutex // Global single-desktop execution lock across all sessions
	sessions    map[string]*cuaClient
}

// Keep window references and capture tokens on their originating transport.
type cuaClient struct {
	epoch  string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	lines  *bufio.Scanner
	done   chan struct{}
	cancel context.CancelFunc
	once   sync.Once
	busy   sync.Mutex
	idle   *time.Timer
	id     int
	tools  []cuaTool
}

func (c *cuaClient) expire() {
	// Give an idle driver a chance to exit on EOF. Revocation bypasses
	// this grace period and always stops the process immediately.
	if !c.busy.TryLock() {
		return
	}
	defer c.busy.Unlock()
	_ = c.stdin.Close()
	select {
	case <-c.done:
	case <-time.After(time.Second):
		c.stop()
	}
}

func (c *cuaClient) stop() {
	c.once.Do(func() {
		c.cancel()
		_ = c.cmd.Process.Kill()
		_ = c.stdin.Close()
		<-c.done
	})
}

func (d *Dispatcher) StopComputerUse() {
	b := &d.cua
	b.mu.Lock()
	defer b.mu.Unlock()
	b.generation++
	for id, c := range b.sessions {
		c.stop()
		delete(b.sessions, id)
	}
}

// StopComputerUseForSession immediately stops and removes any active Cua Driver
// subprocess bound to sessionID without affecting other live sessions.
func (d *Dispatcher) StopComputerUseForSession(sessionID string) {
	if d == nil || strings.TrimSpace(sessionID) == "" {
		return
	}
	b := &d.cua
	b.mu.Lock()
	c := b.sessions[sessionID]
	if c != nil {
		delete(b.sessions, sessionID)
	}
	b.mu.Unlock()
	if c != nil {
		c.stop()
	}
}

func (d *Dispatcher) ComputerToolNames() []string {
	b := &d.cua
	b.mu.Lock()
	defer b.mu.Unlock()
	var names []string
	for _, c := range b.sessions {
		if len(c.tools) > 0 {
			for _, t := range c.tools {
				names = append(names, t.Name)
			}
			break
		}
	}
	return names
}

func (d *Dispatcher) openCUA(session string, l computerLease) (*cuaClient, error) {
	b := &d.cua
	if b.sessions == nil {
		b.sessions = make(map[string]*cuaClient)
	}
	if c := b.sessions[session]; c != nil {
		select {
		case <-c.done:
		default:
			if c.epoch == l.Epoch && c.cmd.Path == l.Path {
				return c, nil
			}
			c.stop()
		}
		delete(b.sessions, session)
	}
	if len(b.sessions) >= 4 {
		// Reclaim one idle (non-busy) driver session so additional sessions can
		// use CUA without exceeding the subprocess cap.
		evicted := false
		for sid, other := range b.sessions {
			if other != nil && other.busy.TryLock() {
				delete(b.sessions, sid)
				other.busy.Unlock()
				go other.stop()
				evicted = true
				break
			}
		}
		if !evicted {
			return nil, errCUA
		}
	}
	cmd := exec.Command(l.Path, "mcp")
	cmd.Env = []string{}
	for _, key := range []string{"HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP", "LANG", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, errCUA
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, errCUA
	}
	if cmd.Start() != nil {
		in.Close()
		out.Close()
		return nil, errCUA
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := &cuaClient{epoch: l.Epoch, cmd: cmd, stdin: in, lines: bufio.NewScanner(out), done: make(chan struct{}), cancel: cancel}
	c.lines.Buffer(make([]byte, 65536), 16<<20)
	b.sessions[session] = c
	c.idle = time.AfterFunc(2*time.Minute, c.expire)
	go func() {
		_ = cmd.Wait()
		close(c.done)
		cancel()
		b.mu.Lock()
		defer b.mu.Unlock()
		c.idle.Stop()
		if b.sessions[session] == c {
			delete(b.sessions, session)
		}
	}()
	// A held broker request wakes on stop or disable. Losing Desktop also
	// revokes the lease; a rapid off/on cycle cannot revive an old epoch.
	go func() {
		defer c.stop()
		for ctx.Err() == nil {
			state := d.computerState(ctx, session, "computer.watch", l.Epoch)
			if !state.active() || state.Epoch != l.Epoch {
				return
			}
		}
	}()
	return c, nil
}

func (c *cuaClient) rpc(method string, params any, result any) error {
	req := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
	if result != nil {
		c.id++
		req["id"] = c.id
	}
	if json.NewEncoder(c.stdin).Encode(req) != nil {
		return errCUA
	}
	if result == nil {
		return nil
	}
	for c.lines.Scan() {
		var frame struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      *int            `json:"id"`
			Method  string          `json:"method"`
			Result  json.RawMessage `json:"result"`
			Error   json.RawMessage `json:"error"`
		}
		if json.Unmarshal(c.lines.Bytes(), &frame) != nil || frame.JSONRPC != "2.0" {
			return errCUA
		}
		if frame.ID == nil && strings.HasPrefix(frame.Method, "notifications/") {
			continue
		}
		if frame.ID == nil || *frame.ID != c.id || len(frame.Error) > 0 || json.Unmarshal(frame.Result, result) != nil {
			return errCUA
		}
		return nil
	}
	return errCUA
}

func (c *cuaClient) initialize() ([]cuaTool, error) {
	var init struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if c.rpc("initialize", map[string]any{
		"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]string{"name": "Gian", "version": "0.8.7"},
	}, &init) != nil || init.ProtocolVersion == "" || c.rpc("notifications/initialized", struct{}{}, nil) != nil {
		return nil, errCUA
	}
	var tools []cuaTool
	params := map[string]string{}
	seen := map[string]bool{}
	for page := 0; page < 8; page++ {
		var list struct {
			Tools []cuaTool `json:"tools"`
			Next  string    `json:"nextCursor"`
		}
		if c.rpc("tools/list", params, &list) != nil {
			return nil, errCUA
		}
		for _, t := range list.Tools {
			if !slices.Contains(cuaAllowed, t.Name) || seen[t.Name] || t.InputSchema["type"] != "object" || strings.HasPrefix(strings.ToUpper(t.Description), "DEPRECATED") {
				continue
			}
			seen[t.Name] = true
			if t.Name == "check_permissions" {
				props, _ := t.InputSchema["properties"].(map[string]any)
				delete(props, "prompt")
				delete(props, "probe_direct_capture")
			}
			t.Name = "cua_" + t.Name
			tools = append(tools, t)
		}
		if list.Next == "" && len(tools) > 0 {
			return tools, nil
		}
		if list.Next == "" {
			break
		}
		params["cursor"] = list.Next
	}
	return nil, errCUA
}

// A single outstanding desktop action across all sessions avoids concurrent
// desktop control and stale queued actions. Kill on timeout or transport
// failure; never retry an action.
func (d *Dispatcher) cuaRequest(ctx context.Context, a Actor, name string, args map[string]any) ([]cuaTool, json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	isCall := name != ""
	auditDeny := func(reason string, err error) ([]cuaTool, json.RawMessage, error) {
		if isCall {
			d.logToolAccessAudit(ctx, a, name, "denied", reason)
		}
		return nil, nil, err
	}
	auditErr := func(reason string, err error) ([]cuaTool, json.RawMessage, error) {
		if isCall {
			d.logToolAccessAudit(ctx, a, name, "error", reason)
		}
		return nil, nil, err
	}
	if isCall {
		if a.Provisional {
			return auditDeny("provisional_credential", errCUAProvis)
		}
		if !slices.Contains(cuaAllowed, strings.TrimPrefix(name, "cua_")) {
			return auditDeny("tool_not_allowed", errCUADenied)
		}
	}
	if name == "cua_check_permissions" && (len(args) > 1 || len(args) == 1 && args["session"] == nil) {
		return auditDeny("invalid_argument", errCUABadArgs)
	}
	b := &d.cua
	b.mu.Lock()
	generation := b.generation
	b.mu.Unlock()
	l, denyReason, accessErr := d.cuaAccessCheck(ctx, a, isCall)
	if accessErr != nil {
		return auditDeny(denyReason, accessErr)
	}
	if isCall {
		if !b.desktopBusy.TryLock() {
			return auditDeny("desktop_busy", errCUABusy)
		}
		defer b.desktopBusy.Unlock()
	}
	b.mu.Lock()
	// A stop during the broker round trip must not spawn a stale driver.
	if generation != b.generation {
		b.mu.Unlock()
		return auditDeny("lease_changed", errCUA)
	}
	c, err := d.openCUA(a.SessionID, l)
	if err == nil && !isCall && len(c.tools) > 0 {
		b.mu.Unlock()
		return c.tools, nil, nil
	}
	if err != nil {
		b.mu.Unlock()
		return auditErr("driver_start_failed", errCUA)
	}
	if !c.busy.TryLock() {
		b.mu.Unlock()
		return auditDeny("session_busy", errCUABusy)
	}
	c.idle.Reset(2 * time.Minute)
	b.mu.Unlock()
	defer c.busy.Unlock()
	stop := context.AfterFunc(ctx, c.stop)
	defer stop()
	if c.tools == nil {
		tools, err := c.initialize()
		if err != nil {
			c.stop()
			return auditErr("driver_init_failed", errCUA)
		}
		b.mu.Lock()
		c.tools = tools
		b.mu.Unlock()
	}
	// Initialization can take seconds. Never carry a stale authorization
	// across that delay or a concurrent disable/re-enable.
	current, reReason, reErr := d.cuaAccessCheck(ctx, a, false)
	if reErr != nil || current.Epoch != l.Epoch || current.Path != l.Path || ctx.Err() != nil {
		c.stop()
		if reErr != nil {
			return auditDeny(reReason, reErr)
		}
		return auditDeny("lease_changed", errCUA)
	}
	if !isCall {
		return c.tools, nil, nil
	}
	if !slices.ContainsFunc(c.tools, func(t cuaTool) bool { return t.Name == name }) {
		return auditDeny("tool_not_advertised", errCUADenied)
	}
	if args == nil {
		args = map[string]any{}
	}
	var raw json.RawMessage
	if c.rpc("tools/call", map[string]any{"name": strings.TrimPrefix(name, "cua_"), "arguments": args}, &raw) != nil || ctx.Err() != nil {
		c.stop()
		return auditErr("driver_call_failed", errCUA)
	}
	d.logToolAccessAudit(ctx, a, name, "allowed", "")
	return nil, raw, nil
}
