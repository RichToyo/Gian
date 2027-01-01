package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/google/uuid"
)

type frontCall func(string, json.RawMessage) (json.RawMessage, error)

// A slot owns every resource of one isolated session. Its delegate stays nil
// until an owner turn claims it; discovery never grants permission to call.
type frontSlot struct {
	ctx          context.Context
	cancel       context.CancelFunc
	dir, sid     string
	client       *proxy.Client
	server       *http.Server
	serveDone    chan struct{}
	session      proxy.WireSession
	enforcement  string
	config       proxy.ConfigMap
	fingerprint  [32]byte
	mu           sync.Mutex
	call         frontCall
	notification func(*proxy.Notification)
	closed       bool
	calls        sync.WaitGroup
	closeOnce    sync.Once
}

func (s *frontSlot) dispatch(name string, args json.RawMessage) (json.RawMessage, error) {
	s.mu.Lock()
	call := s.call
	if s.closed || call == nil || s.ctx.Err() != nil {
		s.mu.Unlock()
		return nil, pafront.ErrDenied
	}
	s.calls.Add(1)
	s.mu.Unlock()
	defer s.calls.Done()
	return call(name, args)
}

func (s *frontSlot) attach(call frontCall, notification func(*proxy.Notification)) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.call != nil || s.ctx.Err() != nil || s.client.IsClosed() {
		return false
	}
	select {
	case <-s.client.WaitDone():
		return false
	default:
	}
	s.call, s.notification = call, notification
	return true
}

func (s *frontSlot) close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.call, s.notification = nil, nil
		s.mu.Unlock()
		s.cancel()
		if s.server != nil {
			_ = s.server.Close()
			<-s.serveDone
		}
		s.calls.Wait()
		if s.client != nil {
			if s.session.StreamID != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
				_, _ = s.client.SessionClose(ctx, s.sid, s.session.StreamID)
				cancel()
			}
			_ = s.client.Close(context.Background())
		}
		if s.dir != "" {
			_ = os.RemoveAll(s.dir)
		}
	})
}

// Hash launch policy and credentials in memory only. Resolve against the same
// isolated directory at claim time so path-dependent launch policy is checked.
// No fingerprint, environment value, or launch argument is written to logs.
func (f *paFront) slotSpec(ctx context.Context, cfg pa.FrontSettings, dir string) (proxy.SpawnSpec, [32]byte, error) {
	spec, err := f.sessions.IsolatedProxySpec(ctx, cfg.AgentID, cfg.Provider, dir)
	if err != nil {
		return spec, [32]byte{}, err
	}
	spec.EnvOptions.PluginDataDir = dir
	agent, err := f.db.Agents().Get(ctx, cfg.AgentID)
	if err != nil {
		return spec, [32]byte{}, err
	}
	baseEnv := spec.BaseEnv
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	raw, err := json.Marshal(struct {
		Agent    any
		Settings [5]string
		Command  string
		Args     []string
		WorkDir  string
		Env      []string
		Options  proxy.ProxyEnvOptions
		Host     [3]string
		Files    [2]string
	}{agent, [5]string{cfg.AgentID, cfg.Provider, cfg.Mode, cfg.Model, cfg.Effort}, spec.Command, spec.Args, spec.WorkDir, baseEnv, spec.EnvOptions, [3]string{spec.HostName, spec.HostVersion, spec.Locale}, [2]string{frontFileIdentity(spec.Command), frontFileIdentity(spec.EnvOptions.RuntimeBin)}})
	return spec, sha256.Sum256([]byte(strings.ReplaceAll(string(raw), dir, "<isolated-front>"))), err
}

func frontFileIdentity(path string) string {
	stat, err := os.Stat(path)
	if err != nil {
		return "unavailable"
	}
	return fmt.Sprintf("%d:%d:%d", stat.Size(), stat.ModTime().UnixNano(), stat.Mode())
}

func (f *paFront) prepareSlot(lifetime, ctx context.Context, cfg pa.FrontSettings, timing *frontTiming, preparing ...func(*frontSlot)) (slot *frontSlot, stage string, err error) {
	s := &frontSlot{sid: uuid.NewString()}
	s.ctx, s.cancel = context.WithCancel(lifetime)
	rpcCtx, cancelRPC := context.WithCancel(ctx)
	stopRPC := context.AfterFunc(s.ctx, cancelRPC)
	defer stopRPC()
	defer cancelRPC()
	ctx = rpcCtx
	defer func() {
		if err != nil {
			s.close()
		}
	}()
	tokenFn := f.frontToken
	if tokenFn == nil {
		tokenFn = mcp.FrontToken
	}
	token, err := tokenFn()
	if err != nil {
		return nil, "front_token", err
	}
	if token == "" {
		return nil, "front_token", errors.New("empty front token")
	}
	s.dir, err = os.MkdirTemp("", "gian-pa-front-")
	if err != nil {
		return nil, "spec", err
	}
	spec, fingerprint, err := f.slotSpec(ctx, cfg, s.dir)
	if err != nil {
		return nil, "spec", err
	}
	s.fingerprint = fingerprint
	for _, publish := range preparing {
		publish(s)
	}
	spec.OnSessionFault = func(proxy.SessionFault) { s.cancel() }
	spec.OnNotification = func(n *proxy.Notification) {
		if n.Method == proxy.NotifySessionUpdated && n.SessionID == s.sid {
			if data, ok := n.Data.(proxy.SessionUpdatedData); ok && (data.State == "stale" || data.State == "closed") {
				s.cancel()
			}
		}
		s.mu.Lock()
		fn := s.notification
		s.mu.Unlock()
		if fn != nil {
			fn(n)
		}
	}
	start := time.Now()
	s.client, err = proxy.Spawn(s.ctx, spec)
	timing.spawn = time.Since(start)
	if err != nil {
		return nil, "spawn", err
	}
	start = time.Now()
	info, err := s.client.Initialize(ctx)
	timing.init = time.Since(start)
	if err != nil {
		return nil, "initialize", err
	}
	if info.Plugin.ID != cfg.Provider {
		return nil, "initialize", pafront.ErrDenied
	}
	capability := proxy.InspectFront(cfg.Provider, info.Capabilities)
	f.engine.RecordFrontCapability(cfg.AgentID, cfg.Provider, capability)
	if !capability.Eligible {
		return nil, "capability", pafront.ErrDenied
	}
	s.enforcement = capability.Enforcement
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, "session_create", err
	}
	host, bearer := listener.Addr().String(), "Bearer "+token
	s.server = &http.Server{Handler: mcp.FrontHandler(host, bearer, s.dispatch), ReadTimeout: parequest.FrontLimit, MaxHeaderBytes: 16384}
	s.serveDone = make(chan struct{})
	go func() { defer close(s.serveDone); _ = s.server.Serve(listener) }()
	service := proxy.HostServiceDescriptor{ID: "gian", Protocol: "mcp", Transport: proxy.HostServiceTransport{
		Type: "streamable-http", URL: "http://" + host + "/internal/mcp", Headers: map[string]string{"Authorization": bearer}}}
	start = time.Now()
	created, err := s.client.SessionCreate(ctx, proxy.SessionCreateParams{ToolProfile: hostOnly, SessionID: s.sid,
		Workspace: proxy.WorkspaceSpec{CWD: s.dir, Roots: []string{s.dir}}, HostServices: []proxy.HostServiceDescriptor{service}})
	timing.sessionCreate = time.Since(start)
	if err != nil {
		return nil, "session_create", err
	}
	if created.Session.ToolProfile != hostOnly || created.Session.ID != s.sid || created.Session.StreamID == "" {
		return nil, "session_create", pafront.ErrDenied
	}
	s.session = created.Session
	start = time.Now()
	opts, resolved := resolveFrontTurnOptions(ctx, s.client, cfg, s.session, f.sessions)
	s.config = buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
	timing.resolveOpts = time.Since(start)
	if s.ctx.Err() != nil {
		return nil, "session_create", pafront.ErrDenied
	}
	return s, "", nil
}
