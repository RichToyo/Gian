package connector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// stderrTail drains stderr even for chatty children. Never forward raw
// bytes to the host logger, RPC errors, traces or the management API.
type stderrTail struct {
	data [4096]byte
	next int
}

func (b *stderrTail) Write(p []byte) (int, error) {
	n := len(p)
	if n >= len(b.data) {
		p = p[n-len(b.data):]
		b.next = 0
	}
	k := copy(b.data[b.next:], p)
	copy(b.data[:], p[k:])
	b.next = (b.next + len(p)) % len(b.data)
	return n, nil
}

type stdioProcess struct {
	cmd            *exec.Cmd
	stop           func()
	done           chan struct{}
	frames         chan []byte
	in             *json.Encoder
	secrets        []string
	discoveryBytes int
	next           uint64
	tools          []mcpTool
}

func (pool *stdioPool) start(request context.Context, c ExternalConnector) (*stdioProcess, error) {
	startErr := probeFailure{reason: "no_start", text: "could not start executable"}
	if _, err := exec.LookPath(c.Command); err != nil {
		return nil, probeFailure{reason: "not_found", text: "executable not found"}
	}
	env, _, _, secrets := launchEnv(c)
	for _, key := range c.SecretEnvKeys {
		if pool.secrets == nil {
			return nil, errKeychain
		}
		v, ok, err := pool.secrets.Get(request, c.secretRefs[key], key)
		if err != nil || !ok || v == "" {
			return nil, errKeychain
		}
		env = append(env, key+"="+v)
		secrets = append(secrets, v)
	}
	if err := request.Err(); err != nil {
		return nil, err
	}
	// A successful request releases the process to the pool. A canceled
	// request, idle expiry or invalidation cancels this independent lifetime.
	ctx, cancel := context.WithCancel(context.WithoutCancel(request))
	cmd := exec.CommandContext(ctx, c.Command, c.Args...)
	cmd.Dir, cmd.Env, cmd.Stderr = c.Cwd, env, &stderrTail{}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	killed := make(chan struct{})
	cmd.Cancel = func() error {
		defer close(killed)
		group := -cmd.Process.Pid
		_ = syscall.Kill(group, syscall.SIGTERM)
		time.Sleep(100 * time.Millisecond)
		return syscall.Kill(group, syscall.SIGKILL)
	}
	cmd.WaitDelay = 200 * time.Millisecond
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, startErr
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		stdin.Close()
		return nil, startErr
	}
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, startErr
	}
	cmd.Env = nil
	p := &stdioProcess{cmd: cmd, done: make(chan struct{}), frames: make(chan []byte), in: json.NewEncoder(stdin), secrets: secrets}
	p.stop = sync.OnceFunc(func() {
		cancel()
		// Do not reap the leader until after escalation: a descendant
		// can inherit the pipes and the group ID must not be recycled.
		<-killed
		_ = stdin.Close()
		_ = stdout.Close()
		_ = cmd.Wait()
		close(p.done)
	})
	go p.read(stdout)
	return p, nil
}

func (p *stdioProcess) read(stdout io.Reader) {
	defer close(p.frames)
	defer p.stop()
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(nil, MaxRPCBodyBytes+4096)
	scanner.Split(splitStdio)
	for scanner.Scan() {
		select {
		case p.frames <- bytes.Clone(scanner.Bytes()):
		case <-p.done:
			return
		}
	}
}

// MCP uses newline-delimited JSON. Accept length-prefixed replies from
// older servers too, with an independent cap on the header and payload.
func splitStdio(data []byte, eof bool) (int, []byte, error) {
	line, _, found := bytes.Cut(data, []byte("\n"))
	if !found || len(line) < 15 || !bytes.EqualFold(line[:15], []byte("content-length:")) {
		return bufio.ScanLines(data, eof)
	}
	header, _, ok := bytes.Cut(data, []byte("\r\n\r\n"))
	if !ok && !eof && len(data) < 4096 {
		return 0, nil, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(line[15:])))
	if !ok || len(header) > 4096 || err != nil || n < 1 || n > MaxRPCBodyBytes {
		return 0, nil, errInvalidReply
	}
	start := len(header) + 4
	if len(data) < start+n {
		if eof {
			return 0, nil, errInvalidReply
		}
		return 0, nil, nil
	}
	return start + n, data[start : start+n], nil
}

// The slot serializes complete exchanges. Never retry tools/call: the
// child can fail after committing a side effect but before its reply.
func (p *stdioProcess) exchange(req probeRequest, _ string) (json.RawMessage, error) {
	if req.ID != "" {
		p.next++
		req.ID = strconv.FormatUint(p.next, 10)
	}
	if err := p.in.Encode(req); err != nil {
		return nil, p.ended()
	}
	if req.ID == "" {
		return nil, nil
	}
	remaining := MaxRPCBodyBytes
	for raw := range p.frames {
		remaining -= len(raw) + 1
		if remaining < 0 {
			return nil, errInvalidReply
		}
		msg := readMessage(raw, req.ID)
		switch {
		case msg.reply != nil:
			if err := p.in.Encode(msg.reply); err != nil {
				return nil, p.ended()
			}
		case msg.failed:
			return nil, errInvalidReply
		case msg.result != nil:
			if req.Method == "tools/list" {
				p.discoveryBytes += len(msg.result)
				if p.discoveryBytes > MaxRPCBodyBytes {
					return nil, probeFailure{reason: "tools", text: "tool metadata limit exceeded"}
				}
			}
			return msg.result, nil
		}
	}
	return nil, p.ended()
}

func (p *stdioProcess) ended() error {
	p.stop()
	if code := p.cmd.ProcessState.ExitCode(); code >= 0 {
		return probeFailure{reason: "exited", text: fmt.Sprintf("the command ended with exit code %d", code), exit: code}
	}
	return errInvalidReply
}
