package imv2_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/store/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/transport/httpapi"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	hostsqlite "github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// --- In-process Dual-Host Gian-IM V2 + V1 Harness ---

type dualHostDevice struct {
	deviceID    string
	deviceLabel string
	pubKey      ed25519.PublicKey
	owner       contract.Actor
	ownerHandle string
	ownerName   string
	bot         contract.Actor
	botHandle   string
	botName     string
}

type memAttachment struct {
	ref  contract.AttachmentRef
	data []byte
}

type dualHostAttachmentStore struct {
	mu    sync.RWMutex
	blobs map[string]memAttachment // convID + "\x00" + attID
}

func newDualHostAttachmentStore() *dualHostAttachmentStore {
	return &dualHostAttachmentStore{blobs: make(map[string]memAttachment)}
}

func (s *dualHostAttachmentStore) Upload(_ context.Context, _, convID, _, filename string, r io.Reader) (contract.AttachmentRef, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return contract.AttachmentRef{}, &contract.Error{Code: contract.Internal, Message: "read attachment failed"}
	}
	id := "att_" + uuid.NewString()[:8]
	ct := http.DetectContentType(data)
	if strings.HasSuffix(strings.ToLower(filename), ".txt") {
		ct = "text/plain; charset=utf-8"
	}
	ref := contract.AttachmentRef{
		ID:          id,
		Name:        filename,
		ContentType: ct,
		Size:        int64(len(data)),
	}
	s.mu.Lock()
	s.blobs[convID+"\x00"+id] = memAttachment{ref: ref, data: data}
	s.mu.Unlock()
	return ref, nil
}

func (s *dualHostAttachmentStore) Open(_ context.Context, _, convID, attID string) (contract.AttachmentRef, io.ReadCloser, error) {
	s.mu.RLock()
	item, ok := s.blobs[convID+"\x00"+attID]
	s.mu.RUnlock()
	if !ok {
		return contract.AttachmentRef{}, nil, &contract.Error{Code: contract.NotFound, Message: "attachment not found"}
	}
	return item.ref, io.NopCloser(bytes.NewReader(item.data)), nil
}

type dualHostServer struct {
	companyID string
	coreSvc   *core.Service
	store     *sqlite.Store
	attStore  *dualHostAttachmentStore

	mu        sync.RWMutex
	enrollSeq int
	devices   map[string]*dualHostDevice
	actors    map[string]contract.Actor
	members   map[string]im.WireMember

	handler http.Handler
	addr    string
	srv     *httptest.Server
}

func newDualHostServer(t *testing.T, companyID string) *dualHostServer {
	t.Helper()
	dir := t.TempDir()
	st, err := sqlite.Open(filepath.Join(dir, "server.db"))
	if err != nil {
		t.Fatalf("open server sqlite: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	s := &dualHostServer{
		companyID: companyID,
		coreSvc:   core.New(st, nil, nil),
		store:     st,
		attStore:  newDualHostAttachmentStore(),
		devices:   make(map[string]*dualHostDevice),
		actors:    make(map[string]contract.Actor),
		members:   make(map[string]im.WireMember),
	}

	v2Handler := httpapi.NewWithOptions(s.coreSvc, s, httpapi.Options{
		HostResolver: s,
		Attachments:  s.attStore,
	})

	mux := http.NewServeMux()
	mux.Handle("/v2/", v2Handler)
	mux.HandleFunc("POST /v1/enroll", s.handleV1Enroll)
	mux.HandleFunc("GET /v1/me", s.handleV1Me)
	mux.HandleFunc("GET /v1/members", s.handleV1Members)
	mux.HandleFunc("POST /v1/bots", s.handleV1OnboardBot)
	mux.HandleFunc("PATCH /v1/bots/{botId}", s.handleV1UpdateBot)
	mux.HandleFunc("DELETE /v1/bots/{botId}", s.handleV1OffboardBot)
	s.handler = mux

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen dual host server: %v", err)
	}
	s.addr = ln.Addr().String()
	s.srv = &httptest.Server{Listener: ln, Config: &http.Server{Handler: s.handler}}
	s.srv.Start()
	t.Cleanup(func() {
		if s.srv != nil {
			s.srv.Close()
		}
	})
	return s
}

func (s *dualHostServer) baseURL() string { return "http://" + s.addr }

func (s *dualHostServer) shutdown() {
	if s.srv != nil {
		s.srv.Close()
		s.srv = nil
	}
}

func (s *dualHostServer) restart(t *testing.T) {
	t.Helper()
	ln, err := net.Listen("tcp", s.addr)
	if err != nil {
		t.Fatalf("restart listen %s: %v", s.addr, err)
	}
	s.srv = &httptest.Server{Listener: ln, Config: &http.Server{Handler: s.handler}}
	s.srv.Start()
}

func (s *dualHostServer) registerDevice(dev *dualHostDevice) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.devices[dev.deviceID] = dev
	s.actors[dev.owner.ID] = dev.owner
	hostDev := dev.deviceID
	hostLbl := dev.deviceLabel
	s.members[dev.owner.ID] = im.WireMember{
		ID:          dev.owner.ID,
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      dev.ownerHandle,
		DisplayName: dev.ownerName,
	}
	if dev.bot.ID != "" {
		s.actors[dev.bot.ID] = dev.bot
		s.members[dev.bot.ID] = im.WireMember{
			ID:           dev.bot.ID,
			Kind:         im.MemberKindBot,
			Status:       im.MemberStatusActive,
			Handle:       dev.botHandle,
			DisplayName:  dev.botName,
			HostDeviceID: &hostDev,
			HostLabel:    &hostLbl,
		}
	}
}

func (s *dualHostServer) Authenticate(r *http.Request) (string, contract.Actor, error) {
	ac, err := s.AuthenticateMulti(r)
	return ac.CompanyID, ac.Actor, err
}

func (s *dualHostServer) AuthenticateMulti(r *http.Request) (httpapi.AuthContext, error) {
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(r.Body)
		if err != nil {
			return httpapi.AuthContext{}, &contract.Error{Code: contract.Invalid, Message: "read body failed"}
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	devID := strings.TrimSpace(r.Header.Get(im.HeaderDeviceID))
	s.mu.RLock()
	dev, ok := s.devices[devID]
	s.mu.RUnlock()
	if !ok {
		return httpapi.AuthContext{}, &contract.Error{Code: contract.Unauthenticated, Message: "unknown device"}
	}
	gotDev, _, err := im.VerifyRequestSignature(r, dev.pubKey, body, time.Now().UTC())
	if err != nil || gotDev != dev.deviceID {
		return httpapi.AuthContext{}, &contract.Error{Code: contract.Unauthenticated, Message: "invalid signature"}
	}
	visible := []contract.Actor{dev.owner}
	hostedBots := make(map[string]contract.Actor)
	s.mu.RLock()
	if dev.bot.ID != "" {
		visible = append(visible, dev.bot)
		hostedBots[dev.bot.ID] = dev.bot
	}
	for _, wm := range s.members {
		if wm.Kind == im.MemberKindBot && wm.Status == im.MemberStatusActive && wm.HostDeviceID != nil && *wm.HostDeviceID == dev.deviceID {
			if _, already := hostedBots[wm.ID]; !already {
				a := contract.Actor{Kind: contract.Bot, ID: wm.ID, HostID: dev.deviceID}
				visible = append(visible, a)
				hostedBots[wm.ID] = a
			}
		}
	}
	s.mu.RUnlock()
	actor := dev.owner
	if asBot := strings.TrimSpace(r.Header.Get(contract.HeaderAsBotID)); asBot != "" {
		if a, ok := hostedBots[asBot]; ok {
			actor = a
		} else if a, ok := hostedBots["bot_"+asBot]; ok {
			actor = a
		} else {
			return httpapi.AuthContext{}, &contract.Error{Code: contract.Forbidden, Message: "bot not hosted by this device"}
		}
	}
	return httpapi.AuthContext{
		CompanyID:     s.companyID,
		Actor:         actor,
		VisibleActors: visible,
	}, nil
}

func (s *dualHostServer) ResolveActor(_ context.Context, _, memberID string) (contract.Actor, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if a, ok := s.actors[memberID]; ok {
		return a, nil
	}
	return contract.Actor{}, &contract.Error{Code: contract.NotFound, Message: "actor not found"}
}

func (s *dualHostServer) handleV1Enroll(w http.ResponseWriter, r *http.Request) {
	var req im.WireEnrollRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	rawPub, err := base64.RawURLEncoding.DecodeString(req.PublicKey)
	if err != nil || len(rawPub) != ed25519.PublicKeySize {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	pub := ed25519.PublicKey(rawPub)
	s.mu.Lock()
	s.enrollSeq++
	seq := s.enrollSeq
	s.mu.Unlock()
	devID := "dev_enrolled_1"
	if seq > 1 {
		devID = "dev_enrolled_" + uuid.NewString()[:8]
	}
	memID := "mem_enrolled_1"
	dev := &dualHostDevice{
		deviceID:    devID,
		deviceLabel: req.DeviceLabel,
		pubKey:      pub,
		owner:       contract.Actor{Kind: contract.Human, ID: memID, HostID: devID},
		ownerHandle: "alice",
		ownerName:   "Alice",
	}
	s.registerDevice(dev)

	// Intentionally omit company_id from POST /v1/enroll so GET /v1/me is proven authoritative.
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(im.WireEnrollResponse{
		DeviceID: devID,
		MemberID: memID,
		Member: im.WireMember{
			ID:          memID,
			Kind:        im.MemberKindHuman,
			Status:      im.MemberStatusActive,
			Handle:      "alice",
			DisplayName: "Alice",
		},
		Device: im.WireTrustedDevice{
			ID:          devID,
			MemberID:    memID,
			DeviceLabel: req.DeviceLabel,
		},
	})
}

func (s *dualHostServer) handleV1Me(w http.ResponseWriter, r *http.Request) {
	ac, err := s.AuthenticateMulti(r)
	if err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	s.mu.RLock()
	dev := s.devices[r.Header.Get(im.HeaderDeviceID)]
	mem := s.members[ac.Actor.ID]
	s.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(im.WireMeResponse{
		CompanyID: s.companyID,
		Member:    mem,
		Device: im.WireTrustedDevice{
			ID:          dev.deviceID,
			MemberID:    dev.owner.ID,
			DeviceLabel: dev.deviceLabel,
		},
	})
}

func (s *dualHostServer) handleV1Members(w http.ResponseWriter, r *http.Request) {
	if _, err := s.AuthenticateMulti(r); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	kindFilter := strings.TrimSpace(r.URL.Query().Get("kind"))
	hostFilter := strings.TrimSpace(r.URL.Query().Get("host_device_id"))
	s.mu.RLock()
	list := make([]im.WireMember, 0, len(s.members))
	for _, m := range s.members {
		if kindFilter != "" && string(m.Kind) != kindFilter {
			continue
		}
		if hostFilter != "" && (m.HostDeviceID == nil || *m.HostDeviceID != hostFilter) {
			continue
		}
		list = append(list, m)
	}
	s.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"members": list})
}

func (s *dualHostServer) handleV1OnboardBot(w http.ResponseWriter, r *http.Request) {
	ac, err := s.AuthenticateMulti(r)
	if err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	var req im.WireOnboardBotRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	devID := r.Header.Get(im.HeaderDeviceID)
	s.mu.Lock()
	for _, existing := range s.members {
		if existing.Status == im.MemberStatusActive && strings.EqualFold(existing.Handle, req.Handle) {
			s.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": "HANDLE_CONFLICT", "message": "handle already taken"})
			return
		}
	}
	botID := "mem_bot_" + uuid.NewString()[:8]
	hostLabel := req.HostLabel
	if hostLabel == nil || strings.TrimSpace(*hostLabel) == "" {
		if dev, ok := s.devices[devID]; ok && dev.deviceLabel != "" {
			hl := dev.deviceLabel
			hostLabel = &hl
		}
	}
	wm := im.WireMember{
		ID:           botID,
		Kind:         im.MemberKindBot,
		Status:       im.MemberStatusActive,
		Handle:       req.Handle,
		DisplayName:  req.DisplayName,
		HostDeviceID: &devID,
		HostLabel:    hostLabel,
		Metadata:     req.Metadata,
	}
	s.actors[botID] = contract.Actor{Kind: contract.Bot, ID: botID, HostID: devID}
	s.members[botID] = wm
	if dev, ok := s.devices[devID]; ok && dev.bot.ID == "" {
		dev.bot = s.actors[botID]
		dev.botHandle = req.Handle
		dev.botName = req.DisplayName
	}
	s.mu.Unlock()
	_ = ac
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]any{"bot": wm})
}

func (s *dualHostServer) handleV1UpdateBot(w http.ResponseWriter, r *http.Request) {
	if _, err := s.AuthenticateMulti(r); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	botID := r.PathValue("botId")
	var req im.WireUpdateBotRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	wm, ok := s.members[botID]
	if !ok {
		s.mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if req.DisplayName != nil {
		wm.DisplayName = *req.DisplayName
	}
	if req.HostLabel != nil {
		wm.HostLabel = req.HostLabel
	}
	if len(req.Metadata) > 0 {
		wm.Metadata = req.Metadata
	}
	s.members[botID] = wm
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"bot": wm})
}

func (s *dualHostServer) handleV1OffboardBot(w http.ResponseWriter, r *http.Request) {
	if _, err := s.AuthenticateMulti(r); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	botID := r.PathValue("botId")
	s.mu.Lock()
	wm, ok := s.members[botID]
	if !ok {
		s.mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
		return
	}
	wm.Status = im.MemberStatusOffboarded
	s.members[botID] = wm
	delete(s.actors, botID)
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"bot": wm})
}

type recordedWS struct {
	mu     sync.Mutex
	frames []ws.OutboundMessage
}

func (w *recordedWS) Broadcast(msg ws.OutboundMessage) {
	w.mu.Lock()
	w.frames = append(w.frames, msg)
	w.mu.Unlock()
}

func (w *recordedWS) hasType(typ string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, f := range w.frames {
		if f.Type == typ {
			return true
		}
	}
	return false
}

type recordedBus struct {
	mu     sync.Mutex
	events []bus.Event
}

func (b *recordedBus) Publish(ev bus.Event) {
	b.mu.Lock()
	b.events = append(b.events, ev)
	b.mu.Unlock()
}

func (b *recordedBus) hasChangedScope(scope string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, ev := range b.events {
		if ev.Topic == "im:changed" {
			if ch, ok := ev.Payload.(im.WSChangedEvent); ok && ch.Scope == scope {
				return true
			}
		}
	}
	return false
}

type testHostNode struct {
	rt      *imv2.Runtime
	bridge  *imv2.PABridge
	drv     *imv2.ChannelDriver
	mux     *http.ServeMux
	wsRec   *recordedWS
	busRec  *recordedBus
	wakeMu  sync.Mutex
	wakes   []im.BotWakeRequest
	privKey ed25519.PrivateKey
}

func (h *testHostNode) wakeCount() int {
	h.wakeMu.Lock()
	defer h.wakeMu.Unlock()
	return len(h.wakes)
}

func (h *testHostNode) wakeSnapshot() []im.BotWakeRequest {
	h.wakeMu.Lock()
	defer h.wakeMu.Unlock()
	out := make([]im.BotWakeRequest, len(h.wakes))
	copy(out, h.wakes)
	return out
}

func newTestHostNode(t *testing.T, srv *dualHostServer, deviceID, deviceLabel, ownerID, ownerHandle, ownerName, botLocalID, botMemberID, botHandle, botName string) *testHostNode {
	t.Helper()
	ctx := context.Background()
	kp, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("generate keypair: %v", err)
	}
	dev := &dualHostDevice{
		deviceID:    deviceID,
		deviceLabel: deviceLabel,
		pubKey:      kp.PublicKey,
		owner:       contract.Actor{Kind: contract.Human, ID: ownerID, HostID: deviceID},
		ownerHandle: ownerHandle,
		ownerName:   ownerName,
		bot:         contract.Actor{Kind: contract.Bot, ID: botMemberID, HostID: deviceID},
		botHandle:   botHandle,
		botName:     botName,
	}
	srv.registerDevice(dev)

	node := &testHostNode{
		wsRec:   &recordedWS{},
		busRec:  &recordedBus{},
		privKey: kp.PrivateKey,
	}

	ks := &memKeyStore{pair: &kp}
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:     t.TempDir(),
		LocalHostID: deviceID,
		CompanyID:   srv.companyID,
		Account: &im.AccountRecord{
			State:             im.AccountStateEnrolled,
			ServerURL:         srv.baseURL(),
			DeviceID:          deviceID,
			DeviceLabel:       deviceLabel,
			MemberID:          ownerID,
			MemberHandle:      ownerHandle,
			MemberDisplayName: ownerName,
			CompanyID:         srv.companyID,
			EnrollmentID:      "enr_" + deviceID,
		},
		KeyStore: ks,
		WSHub:    node.wsRec,
		Bus:      node.busRec,
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			node.wakeMu.Lock()
			node.wakes = append(node.wakes, req)
			node.wakeMu.Unlock()
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "dispatched"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewRuntime %s: %v", deviceID, err)
	}
	t.Cleanup(func() { _ = rt.Close(ctx) })

	if botLocalID != "" {
		rt.RegisterLocalBot(imv2.LocalBot{
			ID:          botLocalID,
			MemberID:    botMemberID,
			Handle:      botHandle,
			DisplayName: botName,
		})
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	node.rt = rt
	node.bridge = rt.NewPABridge()
	node.drv = rt.NewChannelDriver()
	node.mux = mux
	return node
}

type memKeyStore struct {
	mu   sync.Mutex
	pair *im.IdentityKeyPair
}

func (k *memKeyStore) Load() (im.IdentityKeyPair, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.pair == nil {
		return im.IdentityKeyPair{}, errors.New("no key")
	}
	return *k.pair, nil
}

func (k *memKeyStore) Save(p im.IdentityKeyPair) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	cp := p
	k.pair = &cp
	return nil
}

func (k *memKeyStore) Delete() error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.pair = nil
	return nil
}

func doIMReq(t *testing.T, mux *http.ServeMux, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, rdr)
	req.Host = "127.0.0.1:8990"
	req.Header.Set("Origin", "http://127.0.0.1:8990")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

// --- Test 1: Zero 501 routes across the entire /api/im/* + /api/profile surface ---

func TestDualHostZero501Routes(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_zero501")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_a", "alice", "Alice", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_b", "bob", "Bob", "botb", "bot_b", "botb", "Bot B")
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B enable public DM for botb: %d %s", rec.Code, rec.Body.String())
	}
	_, _ = hostA.rt.SyncRemoteMembers(ctx)
	_, _ = hostB.rt.SyncRemoteMembers(ctx)

	assertNot501 := func(method, path string, body any) *httptest.ResponseRecorder {
		rec := doIMReq(t, hostA.mux, method, path, body, nil)
		if rec.Code == http.StatusNotImplemented {
			t.Fatalf("route %s %s returned 501 Not Implemented: %s", method, path, rec.Body.String())
		}
		return rec
	}

	// Profile & Status
	if r := assertNot501("GET", "/api/profile", nil); r.Code != http.StatusOK {
		t.Fatalf("GET /api/profile: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("PUT", "/api/profile", map[string]any{"display_name": "Alice Updated"}); r.Code != http.StatusOK {
		t.Fatalf("PUT /api/profile: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("GET", "/api/im/status", nil); r.Code != http.StatusOK {
		t.Fatalf("GET /api/im/status: %d %s", r.Code, r.Body.String())
	}

	// Bots & Directory & Dynamic A+ shims
	if r := assertNot501("GET", "/api/im/bots", nil); r.Code != http.StatusOK {
		t.Fatalf("GET /api/im/bots: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("POST", "/api/im/bots/publish", map[string]any{"local_bot_ids": []string{"bota"}, "confirmed": true}); r.Code != http.StatusOK {
		t.Fatalf("POST /api/im/bots/publish: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("POST", "/api/im/bots/reconcile", map[string]any{"local_bot_ids": []string{"bota"}}); r.Code != http.StatusOK {
		t.Fatalf("POST /api/im/bots/reconcile: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("GET", "/api/im/bots/bota/dm-policy", nil); r.Code != http.StatusOK {
		t.Fatalf("GET dm-policy: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("PUT", "/api/im/bots/bota/dm-policy", map[string]any{"dm_visibility": "public"}); r.Code != http.StatusOK {
		t.Fatalf("PUT dm-policy: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("POST", "/api/im/bots/bota/dm-sync", map[string]any{"enabled": true}); r.Code != http.StatusOK {
		t.Fatalf("POST dm-sync: %d %s", r.Code, r.Body.String())
	}
	if r := assertNot501("GET", "/api/im/members", nil); r.Code != http.StatusOK {
		t.Fatalf("GET /api/im/members: %d %s", r.Code, r.Body.String())
	}

	// Conversations, Channels, DM
	chRec := assertNot501("POST", "/api/im/conversations", map[string]any{"name": "zero-501-chan", "member_ids": []string{"bot_a"}})
	if chRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/im/conversations: %d %s", chRec.Code, chRec.Body.String())
	}
	var chOut struct {
		Conversation im.Conversation `json:"conversation"`
	}
	_ = json.Unmarshal(chRec.Body.Bytes(), &chOut)
	cid := chOut.Conversation.ID

	assertNot501("GET", "/api/im/conversations", nil)
	assertNot501("GET", "/api/im/conversations/search?q=zero", nil)
	assertNot501("GET", "/api/im/conversations/"+cid, nil)
	assertNot501("PATCH", "/api/im/conversations/"+cid, map[string]any{"topic": "all routes live"})
	assertNot501("POST", "/api/im/conversations/"+cid+"/backfill", map[string]any{})
	assertNot501("GET", "/api/im/conversations/"+cid+"/members", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/members", map[string]any{"member_ids": []string{"mem_b"}})
	assertNot501("DELETE", "/api/im/conversations/"+cid+"/members/mem_b", nil)
	assertNot501("GET", "/api/im/channels/browse", nil)
	assertNot501("GET", "/api/im/channels/search?q=zero", nil)

	dmRec := assertNot501("POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"})
	if dmRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/dm: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmOut)
	if r := assertNot501("POST", "/api/im/dm/join", map[string]any{"conversation_id": dmOut.ID}); r.Code != http.StatusOK {
		t.Fatalf("POST /api/im/dm/join: %d %s", r.Code, r.Body.String())
	}
	assertNot501("GET", "/api/im/dm/search?q=bot", nil)

	// Messages, Search, Threads, Reactions, Pins, Read, Later, Drafts, Forward, Home, Mentions, Receipts, Working
	msgRec := assertNot501("POST", "/api/im/conversations/"+cid+"/messages", map[string]any{"body": "needle message @bota", "mentions": []string{"bot_a"}})
	if msgRec.Code != http.StatusCreated {
		t.Fatalf("POST message: %d %s", msgRec.Code, msgRec.Body.String())
	}
	var msgOut struct {
		Message imv2.WireMessage `json:"message"`
	}
	_ = json.Unmarshal(msgRec.Body.Bytes(), &msgOut)
	mid := msgOut.Message.ID

	assertNot501("GET", "/api/im/conversations/"+cid+"/messages", nil)
	assertNot501("GET", "/api/im/conversations/"+cid+"/search?q=needle", nil)
	assertNot501("GET", "/api/im/conversations/"+cid+"/threads/"+mid, nil)
	assertNot501("PATCH", "/api/im/conversations/"+cid+"/messages/"+mid, map[string]any{"body": "needle edited"})
	assertNot501("POST", "/api/im/conversations/"+cid+"/messages/"+mid+"/reactions", map[string]any{"emoji": "👍", "on": true})
	assertNot501("GET", "/api/im/conversations/"+cid+"/messages/"+mid+"/reactions", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/messages/"+mid+"/pin", map[string]any{})
	assertNot501("GET", "/api/im/conversations/"+cid+"/pins", nil)
	assertNot501("DELETE", "/api/im/conversations/"+cid+"/messages/"+mid+"/pin", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/read", map[string]any{"last_read_message_id": mid})
	assertNot501("GET", "/api/im/conversations/"+cid+"/read", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/threads/"+mid+"/read", map[string]any{"last_read_message_id": mid})
	assertNot501("GET", "/api/im/conversations/"+cid+"/threads/"+mid+"/read", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/threads/read-all", map[string]any{})
	assertNot501("POST", "/api/im/conversations/"+cid+"/threads/"+mid+"/follow", map[string]any{"following": true})
	assertNot501("GET", "/api/im/conversations/"+cid+"/threads/follows", nil)
	assertNot501("GET", "/api/im/mentions", nil)
	assertNot501("GET", "/api/im/home", nil)
	assertNot501("POST", "/api/im/home/item-1/done", map[string]any{"done": true})
	assertNot501("GET", "/api/im/conversations/"+cid+"/receipts", nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/messages/"+mid+"/receipts/bot_a/retry", map[string]any{})
	assertNot501("GET", "/api/im/working?conversation_id="+cid, nil)
	assertNot501("POST", "/api/im/later", map[string]any{"conversation_id": cid, "message_id": mid, "saved": true})
	assertNot501("GET", "/api/im/later", nil)
	assertNot501("POST", "/api/im/later/later-"+mid+"/done", map[string]any{"done": true})
	assertNot501("PUT", "/api/im/drafts", map[string]any{"conversation_id": cid, "body": "wip"})
	assertNot501("GET", "/api/im/drafts", nil)
	assertNot501("POST", "/api/im/forward", map[string]any{"source_conversation_id": cid, "message_ids": []string{mid}, "destination_conversation_id": dmOut.ID})
	assertNot501("DELETE", "/api/im/conversations/"+cid+"/messages/"+mid, nil)
	assertNot501("POST", "/api/im/conversations/"+cid+"/archive", map[string]any{})
	assertNot501("POST", "/api/im/disconnect", map[string]any{})
}

// --- Test 2: Full pa.UnifiedIMBridge lifecycle (directory, send, thread, also_send, edit, delete, reaction, attachments, search, discoverable join, later done) ---

func TestDualHostPABridgeFullLifecycle(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_lifecycle")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_a", "alice", "Alice", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_b", "bob", "Bob", "botb", "bot_b", "botb", "Bot B")
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B enable public DM for botb: %d %s", rec.Code, rec.Body.String())
	}
	_, _ = hostA.rt.SyncRemoteMembers(ctx)
	_, _ = hostB.rt.SyncRemoteMembers(ctx)

	// 1. Open local DM (Owner A + Bot A) and remote DM (Owner A + Bot B).
	localDMRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if localDMRec.Code != http.StatusOK {
		t.Fatalf("open local DM: %d %s", localDMRec.Code, localDMRec.Body.String())
	}
	var localDMOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(localDMRec.Body.Bytes(), &localDMOut)

	remoteDMRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	if remoteDMRec.Code != http.StatusOK {
		t.Fatalf("open remote DM: %d %s", remoteDMRec.Code, remoteDMRec.Body.String())
	}
	var remoteDMOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(remoteDMRec.Body.Bytes(), &remoteDMOut)

	// 2. Verify directory projects accurate canSendOffline (local DM = true, remote DM = false).
	dirItems, err := hostA.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	canOffline := map[string]bool{}
	for _, it := range dirItems {
		cid, _ := it["channelId"].(string)
		ok, _ := it["canSendOffline"].(bool)
		canOffline[cid] = ok
	}
	if !canOffline[localDMOut.ID] {
		t.Fatalf("expected local DM %s canSendOffline=true, got false", localDMOut.ID)
	}
	if canOffline[remoteDMOut.ID] {
		t.Fatalf("expected remote DM %s canSendOffline=false, got true", remoteDMOut.ID)
	}

	// 3. Create channel via PABridge and upload + download an attachment.
	chCreated, err := hostA.bridge.CreateChannel(ctx, "Engineering", []string{"bota"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	chanID, _ := chCreated["channelId"].(string)
	if chanID == "" {
		t.Fatalf("missing channelId: %+v", chCreated)
	}

	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, err := mw.CreateFormFile("file", "spec.txt")
	if err != nil {
		t.Fatalf("CreateFormFile: %v", err)
	}
	const attPayload = "hello v2 attachment bytes"
	_, _ = fw.Write([]byte(attPayload))
	_ = mw.Close()

	upReq := httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+chanID+"/attachments", &mpBuf)
	upReq.SetPathValue("channelId", chanID)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	hostA.bridge.HandleUploadAttachment(upRec, upReq, nil)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("HandleUploadAttachment: %d %s", upRec.Code, upRec.Body.String())
	}
	var upOut struct {
		Ref  string `json:"ref"`
		Name string `json:"name"`
		Mime string `json:"mime"`
		Size int64  `json:"size"`
	}
	_ = json.Unmarshal(upRec.Body.Bytes(), &upOut)
	if upOut.Ref == "" || upOut.Name != "spec.txt" || upOut.Size != int64(len(attPayload)) {
		t.Fatalf("unexpected upload response: %+v", upOut)
	}

	dlReq := httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chanID+"/attachments/"+upOut.Ref, nil)
	dlReq.SetPathValue("channelId", chanID)
	dlReq.SetPathValue("ref", upOut.Ref)
	dlRec := httptest.NewRecorder()
	hostA.bridge.HandleDownloadAttachment(dlRec, dlReq, nil)
	if dlRec.Code != http.StatusOK || dlRec.Body.String() != attPayload {
		t.Fatalf("HandleDownloadAttachment: code=%d body=%q", dlRec.Code, dlRec.Body.String())
	}

	// 4. Send root post (with attachment), regular thread reply, and alsoSend thread reply.
	rootRes, err := hostA.bridge.PostMessage(ctx, chanID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "Launch checklist root post with searchable_token_xyz",
		ClientKey: "cli-root-1",
		Items: []map[string]any{
			{"ref": upOut.Ref, "name": upOut.Name, "mime": upOut.Mime, "size": upOut.Size},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage root: %v", err)
	}
	rootID, _ := rootRes["entryId"].(string)

	_, err = hostA.bridge.PostMessage(ctx, chanID, pa.UnifiedIMPostRequest{
		Action:    "reply",
		RootID:    rootID,
		Text:      "regular thread reply",
		ClientKey: "cli-reply-1",
	})
	if err != nil {
		t.Fatalf("PostMessage regular reply: %v", err)
	}

	alsoRes, err := hostA.bridge.PostMessage(ctx, chanID, pa.UnifiedIMPostRequest{
		Action:    "reply",
		RootID:    rootID,
		AlsoSend:  true,
		Text:      "important update broadcast to channel",
		ClientKey: "cli-also-1",
	})
	if err != nil {
		t.Fatalf("PostMessage alsoSend reply: %v", err)
	}
	alsoID, _ := alsoRes["entryId"].(string)

	// 5. Edit root post & send+delete another post to verify editedAt / deletedAt camelCase projection.
	editRec := doIMReq(t, hostA.mux, "PATCH", "/api/im/conversations/"+chanID+"/messages/"+rootID, map[string]any{
		"body": "Launch checklist root post EDITED searchable_token_xyz",
	}, nil)
	if editRec.Code != http.StatusOK {
		t.Fatalf("PATCH edit: %d %s", editRec.Code, editRec.Body.String())
	}
	if !hostA.wsRec.hasType("im:message_updated") {
		t.Fatalf("expected im:message_updated WS event on edit")
	}

	tombRes, err := hostA.bridge.PostMessage(ctx, chanID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "ephemeral message",
		ClientKey: "cli-del-1",
	})
	if err != nil {
		t.Fatalf("PostMessage tomb: %v", err)
	}
	tombID, _ := tombRes["entryId"].(string)
	delRec := doIMReq(t, hostA.mux, "DELETE", "/api/im/conversations/"+chanID+"/messages/"+tombID, nil, nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("DELETE message: %d %s", delRec.Code, delRec.Body.String())
	}

	// 6. Toggle reaction via PABridge.SetReaction and confirm im:changed(scope="reaction") fires.
	rxRes, err := hostA.bridge.SetReaction(ctx, chanID, rootID, "🎉", true)
	if err != nil {
		t.Fatalf("SetReaction: %v", err)
	}
	if rxList, _ := rxRes["reactions"].([]map[string]any); len(rxList) != 1 || rxList[0]["emoji"] != "🎉" {
		t.Fatalf("unexpected SetReaction payload: %+v", rxRes)
	}
	if !hostA.busRec.hasChangedScope("reaction") {
		t.Fatalf("expected im:changed(scope=reaction) for channels.changed live update")
	}

	// 7. Verify GetHistory projects single-row alsoSend (zero mirror rows) + camelCase V2 fields.
	hist, err := hostA.bridge.GetHistory(ctx, chanID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory: %v", err)
	}
	items, _ := hist["items"].([]map[string]any)
	// Expected timeline rows: root post + alsoSend reply + deleted tombstone = 3 (ZERO mirror rows, regular reply stays in thread).
	if len(items) != 3 {
		t.Fatalf("expected exactly 3 timeline items (root + single-row alsoSend + tombstone), got %d: %+v", len(items), items)
	}

	var foundRoot, foundAlso, foundTomb map[string]any
	for _, it := range items {
		switch it["id"] {
		case rootID:
			foundRoot = it
		case alsoID:
			foundAlso = it
		case tombID:
			foundTomb = it
		}
	}
	if foundRoot == nil || foundRoot["kind"] != "post" || foundRoot["editedAt"] == nil || foundRoot["deliveryState"] != "sent" || foundRoot["clientMsgId"] != "cli-root-1" {
		t.Fatalf("unexpected root projection: %+v", foundRoot)
	}
	if atts, _ := foundRoot["attachments"].([]map[string]any); len(atts) != 1 || atts[0]["ref"] != upOut.Ref {
		t.Fatalf("expected projected attachment on root, got %+v", foundRoot["attachments"])
	}
	if foundAlso == nil || foundAlso["kind"] != "reply" || foundAlso["alsoSend"] != true || foundAlso["rootId"] != rootID || foundAlso["rootReplyCount"] != 2 {
		t.Fatalf("unexpected alsoSend projection: %+v", foundAlso)
	}
	if excerpt, _ := foundAlso["rootExcerpt"].(string); !strings.Contains(excerpt, "Launch checklist") {
		t.Fatalf("expected rootExcerpt on alsoSend item, got %+v", foundAlso)
	}
	if foundTomb == nil || foundTomb["deletedAt"] == nil || foundTomb["text"] != "" {
		t.Fatalf("expected camelCase deletedAt tombstone, got %+v", foundTomb)
	}

	// 8. Verify GetThread returns root + both replies.
	threadPage, err := hostA.bridge.GetThread(ctx, chanID, rootID, "", 50)
	if err != nil {
		t.Fatalf("GetThread: %v", err)
	}
	threadItems, _ := threadPage["items"].([]map[string]any)
	if len(threadItems) != 2 {
		t.Fatalf("expected 2 thread replies, got %d", len(threadItems))
	}

	// 9. Verify Search via HTTP, PABridge.HandleSearchChannel, and MCP im.messages.search.
	httpSearch := doIMReq(t, hostA.mux, "GET", "/api/im/conversations/"+chanID+"/search?q=searchable_token_xyz", nil, nil)
	if httpSearch.Code != http.StatusOK || !strings.Contains(httpSearch.Body.String(), rootID) {
		t.Fatalf("HTTP search failed: %d %s", httpSearch.Code, httpSearch.Body.String())
	}
	paSearchReq := httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chanID+"/search?q=searchable_token_xyz", nil)
	paSearchReq.SetPathValue("channelId", chanID)
	paSearchRec := httptest.NewRecorder()
	hostA.bridge.HandleSearchChannel(paSearchRec, paSearchReq, nil)
	if paSearchRec.Code != http.StatusOK || !strings.Contains(paSearchRec.Body.String(), rootID) {
		t.Fatalf("PA bridge search failed: %d %s", paSearchRec.Code, paSearchRec.Body.String())
	}
	mcpSearch, err := hostA.drv.CallIM(ctx, "bota", "", "im.messages.search", map[string]any{
		"conversation_id": chanID,
		"query":           "searchable_token_xyz",
	})
	if err != nil {
		t.Fatalf("MCP im.messages.search: %v", err)
	}
	mcpSearchJSON, _ := json.Marshal(mcpSearch)
	if !strings.Contains(string(mcpSearchJSON), rootID) {
		t.Fatalf("MCP search missing rootID: %s", string(mcpSearchJSON))
	}

	// 10. Discoverable channel browse/search + join (HTTP by Host A human + MCP by Host A bot).
	bChanRec := doIMReq(t, hostB.mux, "POST", "/api/im/conversations", map[string]any{"name": "open-townhall"}, nil)
	if bChanRec.Code != http.StatusCreated {
		t.Fatalf("Host B create discoverable channel: %d %s", bChanRec.Code, bChanRec.Body.String())
	}
	var bChanOut struct {
		Conversation im.Conversation `json:"conversation"`
	}
	_ = json.Unmarshal(bChanRec.Body.Bytes(), &bChanOut)
	openChanID := bChanOut.Conversation.ID

	browseRec := doIMReq(t, hostA.mux, "GET", "/api/im/channels/browse", nil, nil)
	if browseRec.Code != http.StatusOK || !strings.Contains(browseRec.Body.String(), openChanID) {
		t.Fatalf("browse discoverable channels missing %s: %d %s", openChanID, browseRec.Code, browseRec.Body.String())
	}
	searchChRec := doIMReq(t, hostA.mux, "GET", "/api/im/channels/search?q=townhall", nil, nil)
	if searchChRec.Code != http.StatusOK || !strings.Contains(searchChRec.Body.String(), openChanID) {
		t.Fatalf("search discoverable channels missing %s: %d %s", openChanID, searchChRec.Code, searchChRec.Body.String())
	}
	joinRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+openChanID+"/join", map[string]any{}, nil)
	if joinRec.Code != http.StatusOK {
		t.Fatalf("HTTP join discoverable channel: %d %s", joinRec.Code, joinRec.Body.String())
	}
	if _, err := hostA.drv.CallIM(ctx, "bota", "", "im.conversations.manage", map[string]any{
		"action":          "join",
		"conversation_id": openChanID,
	}); err != nil {
		t.Fatalf("MCP join discoverable channel: %v", err)
	}

	// 11. Later save + mark done.
	if r := doIMReq(t, hostA.mux, "POST", "/api/im/later", map[string]any{
		"conversation_id": chanID,
		"message_id":      rootID,
		"saved":           true,
	}, nil); r.Code != http.StatusOK {
		t.Fatalf("POST /api/im/later: %d %s", r.Code, r.Body.String())
	}
	doneLater := doIMReq(t, hostA.mux, "POST", "/api/im/later/later-"+rootID+"/done", map[string]any{"done": true}, nil)
	if doneLater.Code != http.StatusOK {
		t.Fatalf("POST /api/im/later/{id}/done: %d %s", doneLater.Code, doneLater.Body.String())
	}

	// 12. Followed threads + MarkRead + MarkAllRead.
	followBody, _ := json.Marshal(map[string]any{
		"params": map[string]any{
			"channelId": chanID,
			"epoch":     "1",
			"rootId":    rootID,
			"following": true,
		},
	})
	flReq := httptest.NewRequest(http.MethodPut, "/api/pa/followed-threads", bytes.NewReader(followBody))
	flRec := httptest.NewRecorder()
	hostA.bridge.HandleSetFollowedThread(flRec, flReq, nil)
	if flRec.Code != http.StatusOK {
		t.Fatalf("HandleSetFollowedThread: %d %s", flRec.Code, flRec.Body.String())
	}
	followed, err := hostA.bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads: %v", err)
	}
	if flItems, _ := followed["items"].([]map[string]any); len(flItems) != 1 {
		t.Fatalf("expected 1 followed thread, got %+v", followed)
	}
	if _, err := hostA.bridge.AckRead(ctx, chanID, "1", nil, 100); err != nil {
		t.Fatalf("AckRead: %v", err)
	}
	if err := hostA.bridge.MarkAllRead(ctx); err != nil {
		t.Fatalf("MarkAllRead: %v", err)
	}
}

// --- Test 3: Cross-Host DM Wake Isolation & X-Gian-As-Bot-Id Bot Reply ---

func TestDualHostCrossHostDMWakeIsolationAndAsBotReply(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_wake")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_a", "alice", "Alice", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_b", "bob", "Bob", "botb", "bot_b", "botb", "Bot B")

	// Start both hosts' remote sync loops so WS push events flow in real time.
	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 3*time.Second, "Host A and B connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected &&
			hostB.rt.Status().ConnectionState == im.ConnConnected
	})

	// 1. Owner A opens cross-host DM with Bot B (hosted on Host B, opted in to public DM) and sends a message.
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B set botb dm_visibility=public: %d %s", rec.Code, rec.Body.String())
	}
	dmRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host A open DM with bot_b: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmOut)
	crossDMID := dmOut.ID

	sendRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+crossDMID+"/messages", map[string]any{
		"body": "hello remote Bot B",
	}, nil)
	if sendRec.Code != http.StatusCreated {
		t.Fatalf("Host A send to cross-host DM: %d %s", sendRec.Code, sendRec.Body.String())
	}

	// Host B MUST wake bot_b; Host A MUST NOT wake anything.
	waitUntil(t, 3*time.Second, "Host B wakes bot_b", func() bool {
		return hostB.wakeCount() >= 1
	})
	time.Sleep(80 * time.Millisecond)
	if got := hostA.wakeCount(); got != 0 {
		t.Fatalf("cross-host wake leak: Host A woke %d times for Bot B DM: %+v", got, hostA.wakeSnapshot())
	}
	bWakes := hostB.wakeSnapshot()
	if len(bWakes) != 1 || bWakes[0].LocalBotID != "botb" || bWakes[0].Conversation.ID != crossDMID {
		t.Fatalf("unexpected Host B wakes: %+v", bWakes)
	}

	// 2. Bot B replies via MCP ChannelDriver (sends X-Gian-As-Bot-Id: bot_b automatically).
	if _, err := hostB.drv.CallIM(ctx, "botb", "", "im.messages.send", map[string]any{
		"conversation_id": crossDMID,
		"text":            "hi Alice from Bot B via MCP",
	}); err != nil {
		t.Fatalf("Bot B MCP reply: %v", err)
	}

	// 3. Bot B also sends, edits, and deletes a message via HTTP with X-Gian-As-Bot-Id header.
	asBotHdr := map[string]string{contract.HeaderAsBotID: "bot_b"}
	botHTTP := doIMReq(t, hostB.mux, "POST", "/api/im/conversations/"+crossDMID+"/messages", map[string]any{
		"body": "bot B HTTP draft",
	}, asBotHdr)
	if botHTTP.Code != http.StatusCreated {
		t.Fatalf("Bot B HTTP send with X-Gian-As-Bot-Id: %d %s", botHTTP.Code, botHTTP.Body.String())
	}
	var botHTTPOut struct {
		Message imv2.WireMessage `json:"message"`
	}
	_ = json.Unmarshal(botHTTP.Body.Bytes(), &botHTTPOut)
	if botHTTPOut.Message.SenderMemberID != "bot_b" {
		t.Fatalf("expected sender bot_b, got %q", botHTTPOut.Message.SenderMemberID)
	}
	botEdit := doIMReq(t, hostB.mux, "PATCH", "/api/im/conversations/"+crossDMID+"/messages/"+botHTTPOut.Message.ID, map[string]any{
		"body": "bot B HTTP edited",
	}, asBotHdr)
	if botEdit.Code != http.StatusOK {
		t.Fatalf("Bot B HTTP PATCH with X-Gian-As-Bot-Id: %d %s", botEdit.Code, botEdit.Body.String())
	}
	botDel := doIMReq(t, hostB.mux, "DELETE", "/api/im/conversations/"+crossDMID+"/messages/"+botHTTPOut.Message.ID, nil, asBotHdr)
	if botDel.Code != http.StatusOK {
		t.Fatalf("Bot B HTTP DELETE with X-Gian-As-Bot-Id: %d %s", botDel.Code, botDel.Body.String())
	}

	// Bot B's self-authored messages MUST NOT wake Bot B again or wake Host A.
	time.Sleep(80 * time.Millisecond)
	if hostB.wakeCount() != 1 {
		t.Fatalf("Bot B self-authored replies triggered extra wakes: %d", hostB.wakeCount())
	}
	if hostA.wakeCount() != 0 {
		t.Fatalf("Host A unexpectedly woke on Bot B replies: %d", hostA.wakeCount())
	}

	// Host A sees Bot B's MCP reply in conversation history.
	waitUntil(t, 3*time.Second, "Host A sees Bot B reply", func() bool {
		msgs, err := hostA.rt.Client().ListMessages(ctx, crossDMID, "")
		if err != nil {
			return false
		}
		for _, m := range msgs {
			if m.Sender.ID == "bot_b" && m.Body == "hi Alice from Bot B via MCP" {
				return true
			}
		}
		return false
	})

	// 4. Owner A opens local DM with Bot A -> ONLY Host A wakes (Host B stays at 1).
	localDMRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if localDMRec.Code != http.StatusOK {
		t.Fatalf("Host A open DM with bot_a: %d %s", localDMRec.Code, localDMRec.Body.String())
	}
	var localDMOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(localDMRec.Body.Bytes(), &localDMOut)
	if r := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+localDMOut.ID+"/messages", map[string]any{
		"body": "ping local bot A",
	}, nil); r.Code != http.StatusCreated {
		t.Fatalf("send local DM: %d %s", r.Code, r.Body.String())
	}
	waitUntil(t, 3*time.Second, "Host A wakes bot_a", func() bool {
		return hostA.wakeCount() >= 1
	})
	time.Sleep(80 * time.Millisecond)
	if hostB.wakeCount() != 1 {
		t.Fatalf("Host B unexpectedly woke for Host A's local DM: %d", hostB.wakeCount())
	}
}

// --- Test 4: Dynamic A+ Offline Queue (Local DM queues & FIFO replays; Remote DM rejects offline) ---

func TestDualHostDynamicAPlusOfflineQueue(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_offline")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_a", "alice", "Alice", "bota", "bot_a", "bota", "Bot A")
	_ = newTestHostNode(t, srv, "dev_b", "Mac B", "mem_b", "bob", "Bob", "botb", "bot_b", "botb", "Bot B")
	_, _ = hostA.rt.SyncRemoteMembers(ctx)

	// Open both DMs and warm snapshots via directory listing.
	localRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	var localDM struct{ ID string }
	_ = json.Unmarshal(localRec.Body.Bytes(), &localDM)

	remoteRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	var remoteDM struct{ ID string }
	_ = json.Unmarshal(remoteRec.Body.Bytes(), &remoteDM)

	dirItems, err := hostA.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems online: %v", err)
	}
	eligible := map[string]bool{}
	for _, it := range dirItems {
		cid, _ := it["channelId"].(string)
		ok, _ := it["canSendOffline"].(bool)
		eligible[cid] = ok
	}
	if !eligible[localDM.ID] || eligible[remoteDM.ID] {
		t.Fatalf("unexpected canSendOffline eligibility: local=%v remote=%v", eligible[localDM.ID], eligible[remoteDM.ID])
	}

	// Shut down server -> offline!
	srv.shutdown()

	// 1. Local DM queues offline in FIFO order & wakes Bot A immediately.
	if _, err := hostA.bridge.PostMessage(ctx, localDM.ID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "offline msg 1",
		ClientKey: "off-fifo-1",
	}); err != nil {
		t.Fatalf("offline PostMessage 1 on local DM: %v", err)
	}
	if _, err := hostA.bridge.PostMessage(ctx, localDM.ID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "offline msg 2",
		ClientKey: "off-fifo-2",
	}); err != nil {
		t.Fatalf("offline PostMessage 2 on local DM: %v", err)
	}
	// Duplicate clientKey while pending must not duplicate or double-wake.
	if _, err := hostA.bridge.PostMessage(ctx, localDM.ID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "offline msg 1",
		ClientKey: "off-fifo-1",
	}); err != nil {
		t.Fatalf("offline idempotent retry on local DM: %v", err)
	}

	if got := hostA.wakeCount(); got != 2 {
		t.Fatalf("expected 2 immediate offline wakes for local Bot A, got %d", got)
	}

	// PABridge.GetHistory while offline shows both pending items with deliveryState="pending".
	offHist, err := hostA.bridge.GetHistory(ctx, localDM.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory while offline: %v", err)
	}
	offItems, _ := offHist["items"].([]map[string]any)
	if len(offItems) != 2 || offItems[0]["deliveryState"] != "pending" || offItems[1]["deliveryState"] != "pending" {
		t.Fatalf("expected 2 pending items offline, got %+v", offItems)
	}

	// 2. Remote DM (canSendOffline == false) MUST reject offline send!
	if _, err := hostA.bridge.PostMessage(ctx, remoteDM.ID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "must reject offline",
		ClientKey: "off-remote-reject",
	}); err == nil {
		t.Fatalf("expected offline send on remote DM to fail closed, but it succeeded")
	}

	// 3. Restart server and flush offline queue -> exact FIFO replay, zero duplicates!
	srv.restart(t)
	if err := hostA.rt.FlushOfflineQueue(ctx); err != nil {
		t.Fatalf("FlushOfflineQueue: %v", err)
	}
	// Second flush is idempotent no-op.
	if err := hostA.rt.FlushOfflineQueue(ctx); err != nil {
		t.Fatalf("second FlushOfflineQueue: %v", err)
	}

	onHist, err := hostA.bridge.GetHistory(ctx, localDM.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory after flush: %v", err)
	}
	onItems, _ := onHist["items"].([]map[string]any)
	if len(onItems) != 2 {
		t.Fatalf("expected 2 FIFO items after flush (zero duplicates), got %d: %+v", len(onItems), onItems)
	}
	if onItems[0]["text"] != "offline msg 1" || onItems[0]["deliveryState"] != "sent" || onItems[0]["clientMsgId"] != "off-fifo-1" {
		t.Fatalf("unexpected item 0 after flush: %+v", onItems[0])
	}
	if onItems[1]["text"] != "offline msg 2" || onItems[1]["deliveryState"] != "sent" || onItems[1]["clientMsgId"] != "off-fifo-2" {
		t.Fatalf("unexpected item 1 after flush: %+v", onItems[1])
	}
}

// --- Test 5: Identity, authoritative company_id from GET /v1/me, LocalHostID & Enroll/Unenroll Hot-Switch ---

func TestDualHostEnrollHotSwitchCompanyIDAndLocalHostID(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_authoritative")
	dataDir := t.TempDir()
	standaloneID := im.DeriveDataDirProfileID(dataDir)

	hostDB, err := hostsqlite.Open(ctx, hostsqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open host sqlite: %v", err)
	}
	t.Cleanup(func() { _ = hostDB.Close() })
	imStore, err := im.NewStore(ctx, hostDB.Writer(), hostDB.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	ks := &memKeyStore{}
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dataDir,
		LocalHostID:      standaloneID,
		StandaloneHostID: standaloneID,
		IMStore:          imStore,
		KeyStore:         ks,
	})
	if err != nil {
		t.Fatalf("NewRuntime local: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close(ctx) })

	if rt.Mode() != imv2.ModeLocal || rt.LocalHostID() != standaloneID || rt.CompanyID() != imv2.DefaultLocalCompanyID {
		t.Fatalf("unexpected initial local state: mode=%s host=%s comp=%s", rt.Mode(), rt.LocalHostID(), rt.CompanyID())
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	// Enroll: server omits company_id on POST /v1/enroll, returns "comp_authoritative" on GET /v1/me.
	enrollRec := doIMReq(t, mux, "POST", "/api/im/enroll", map[string]any{
		"server_url":      srv.baseURL(),
		"enrollment_code": "CODE-1234",
		"device_label":    "Mac Studio",
	}, nil)
	if enrollRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/im/enroll: %d %s", enrollRec.Code, enrollRec.Body.String())
	}

	if rt.Mode() != imv2.ModeRemote {
		t.Fatalf("expected ModeRemote after enroll, got %s", rt.Mode())
	}
	if rt.CompanyID() != "comp_authoritative" {
		t.Fatalf("expected authoritative company_id from GET /v1/me, got %q (must never be enr_*)", rt.CompanyID())
	}
	if rt.LocalHostID() != "dev_enrolled_1" {
		t.Fatalf("expected LocalHostID == device_id (dev_enrolled_1), got %q", rt.LocalHostID())
	}

	acc, err := imStore.GetAccount(ctx)
	if err != nil || acc == nil || acc.CompanyID != "comp_authoritative" {
		t.Fatalf("expected persisted AccountRecord.CompanyID=comp_authoritative, got %+v err=%v", acc, err)
	}

	// Unenroll: hot-switches back to ModeLocal and restores stable standalone LocalHostID.
	unRec := doIMReq(t, mux, "POST", "/api/im/unenroll", map[string]any{"confirmed": true}, nil)
	if unRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/unenroll: %d %s", unRec.Code, unRec.Body.String())
	}
	if rt.Mode() != imv2.ModeLocal || rt.LocalHostID() != standaloneID || rt.CompanyID() != imv2.DefaultLocalCompanyID {
		t.Fatalf("unexpected post-unenroll state: mode=%s host=%s comp=%s", rt.Mode(), rt.LocalHostID(), rt.CompanyID())
	}
}

// --- Regression Test BUG-1: Model A Auto-Publish on Enroll + Bot Creation, Remote Bot Search & DM ---

func TestDualHostRegressionBug1AutoPublishAndRemoteBotDM(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_bug1")

	makeLocalHost := func(name string) (*imv2.Runtime, *http.ServeMux, *[]im.BotWakeRequest, *sync.Mutex) {
		dir := t.TempDir()
		hostDB, err := hostsqlite.Open(ctx, hostsqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open host sqlite %s: %v", name, err)
		}
		t.Cleanup(func() { _ = hostDB.Close() })
		imStore, err := im.NewStore(ctx, hostDB.Writer(), hostDB.Reader())
		if err != nil {
			t.Fatalf("NewStore %s: %v", name, err)
		}
		var wmu sync.Mutex
		var wakes []im.BotWakeRequest
		rt, err := imv2.NewRuntime(ctx, imv2.Options{
			DataDir:          dir,
			LocalHostID:      im.DeriveDataDirProfileID(dir),
			StandaloneHostID: im.DeriveDataDirProfileID(dir),
			IMStore:          imStore,
			KeyStore:         &memKeyStore{},
			WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
				wmu.Lock()
				wakes = append(wakes, req)
				wmu.Unlock()
				p := im.PhaseWorking
				return im.BotWakeResult{Phase: &p}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewRuntime %s: %v", name, err)
		}
		t.Cleanup(func() { _ = rt.Close(ctx) })
		mux := http.NewServeMux()
		rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
			BindHost:       "127.0.0.1",
			ExpectedOrigin: "http://127.0.0.1:8990",
		})
		return rt, mux, &wakes, &wmu
	}

	rtA, muxA, wakesA, wmuA := makeLocalHost("HostA")
	rtB, muxB, wakesB, wmuB := makeLocalHost("HostB")

	// Pre-register a local bot on Host A BEFORE enroll (must auto-publish on Enroll).
	rtA.RegisterLocalBot(imv2.LocalBot{
		ID:          "pa-bot-a-pre",
		MemberID:    "bot_pa-bot-a-pre",
		Handle:      "bota",
		DisplayName: "Bot A",
	})

	// Enroll BOTH Host A and Host B under the same user account (two different devices).
	if rec := doIMReq(t, muxA, "POST", "/api/im/enroll", map[string]any{
		"server_url":      srv.baseURL(),
		"enrollment_code": "CODE-A",
		"device_label":    "Host A",
	}, nil); rec.Code != http.StatusCreated {
		t.Fatalf("enroll Host A: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doIMReq(t, muxB, "POST", "/api/im/enroll", map[string]any{
		"server_url":      srv.baseURL(),
		"enrollment_code": "CODE-B",
		"device_label":    "Host B",
	}, nil); rec.Code != http.StatusCreated {
		t.Fatalf("enroll Host B: %d %s", rec.Code, rec.Body.String())
	}
	rtA.Start(ctx)
	rtB.Start(ctx)

	// Verify Host A's pre-existing bot was auto-published on Enroll!
	botA, ok := rtA.LookupLocalBot("pa-bot-a-pre")
	if !ok || botA.MemberID == "bot_pa-bot-a-pre" || botA.MemberID == "" {
		t.Fatalf("expected Host A bot to auto-publish on Enroll with server member ID, got %+v", botA)
	}

	// Host B creates a new bot AFTER enroll (simulating pa:changed -> SyncLocalBot).
	rtB.SyncLocalBot(ctx, imv2.LocalBot{
		ID:          "pa-bot-b-new",
		MemberID:    "bot_pa-bot-b-new",
		Handle:      "botb",
		DisplayName: "Bot B",
	})
	botB, ok := rtB.LookupLocalBot("pa-bot-b-new")
	if !ok || botB.MemberID == "bot_pa-bot-b-new" || botB.MemberID == "" {
		t.Fatalf("expected Host B newly created bot to auto-publish via SyncLocalBot, got %+v", botB)
	}

	// Also verify handle collision on Host B retries with disambiguated handle cleanly.
	rtB.SyncLocalBot(ctx, imv2.LocalBot{
		ID:          "pa-bot-b-dup",
		MemberID:    "bot_pa-bot-b-dup",
		Handle:      "bota", // Collides with Host A's "bota"
		DisplayName: "Bot A Clone",
	})
	botBDup, ok := rtB.LookupLocalBot("pa-bot-b-dup")
	if !ok || botBDup.MemberID == "bot_pa-bot-b-dup" || botBDup.Handle == "bota" {
		t.Fatalf("expected handle collision retry to succeed with disambiguated handle, got %+v", botBDup)
	}

	// Re-registering with synthetic MemberID (like pa:changed) must NEVER clobber published MemberID.
	rtB.RegisterLocalBot(imv2.LocalBot{
		ID:          "pa-bot-b-new",
		MemberID:    "bot_pa-bot-b-new",
		Handle:      "botb",
		DisplayName: "Bot B",
	})
	if after, _ := rtB.LookupLocalBot("pa-bot-b-new"); after.MemberID != botB.MemberID {
		t.Fatalf("RegisterLocalBot clobbered published MemberID: want %q got %q", botB.MemberID, after.MemberID)
	}

	// Host B enables public remote DM for Bot B so Host A can discover and DM it.
	if rec := doIMReq(t, muxB, "PUT", "/api/im/bots/pa-bot-b-new/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B enable public DM for Bot B: %d %s", rec.Code, rec.Body.String())
	}

	// Host A searches for remote Bot B via GET /api/im/dm/search?q=Bot+B (exact StartDmDialog path).
	searchRec := doIMReq(t, muxA, "GET", "/api/im/dm/search?q=Bot+B", nil, nil)
	if searchRec.Code != http.StatusOK {
		t.Fatalf("GET /api/im/dm/search: %d %s", searchRec.Code, searchRec.Body.String())
	}
	var searchBody struct {
		DMs []im.DMSearchCandidate `json:"dms"`
	}
	if err := json.Unmarshal(searchRec.Body.Bytes(), &searchBody); err != nil {
		t.Fatalf("decode dm/search: %v", err)
	}
	var foundBotB *im.DMSearchCandidate
	for i := range searchBody.DMs {
		if searchBody.DMs[i].Member.ID == botB.MemberID {
			foundBotB = &searchBody.DMs[i]
			break
		}
	}
	if foundBotB == nil {
		t.Fatalf("Host A dm/search did not find remote Bot B (%s): %+v", botB.MemberID, searchBody.DMs)
	}
	if !foundBotB.CanDM || foundBotB.Member.IsLocal {
		t.Fatalf("expected remote Bot B to have can_dm=true and is_local=false, got %+v", foundBotB)
	}
	if foundBotB.Member.HostLabel == nil || *foundBotB.Member.HostLabel != "Host B" {
		t.Fatalf("expected remote Bot B host_label='Host B', got %+v", foundBotB.Member.HostLabel)
	}

	// Host A opens DM with remote Bot B via POST /api/im/dm {member_id: botB.MemberID}.
	dmRec := doIMReq(t, muxA, "POST", "/api/im/dm", map[string]any{"member_id": botB.MemberID}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/dm remote Bot B: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmResp struct {
		ChannelID    string          `json:"channelId"`
		ID           string          `json:"id"`
		Conversation im.Conversation `json:"conversation"`
	}
	if err := json.Unmarshal(dmRec.Body.Bytes(), &dmResp); err != nil {
		t.Fatalf("decode POST /api/im/dm: %v", err)
	}
	if dmResp.ChannelID == "" || dmResp.ChannelID != dmResp.ID || dmResp.Conversation.ID != dmResp.ChannelID {
		t.Fatalf("malformed POST /api/im/dm response: %+v", dmResp)
	}

	// Host A sends a message in the remote DM; Host B wakes Bot B (Host A wakes 0), Bot B replies.
	bridgeA := rtA.NewPABridge()
	if _, err := bridgeA.PostMessage(ctx, dmResp.ChannelID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "ping remote Bot B",
		ClientKey: "bug1-dm-ping",
	}); err != nil {
		t.Fatalf("PostMessage in remote DM: %v", err)
	}

	deadline := time.Now().Add(4 * time.Second)
	for {
		wmuB.Lock()
		got := len(*wakesB)
		wmuB.Unlock()
		if got == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for Host B to wake remote Bot B on DM message (got %d wakes)", got)
		}
		time.Sleep(20 * time.Millisecond)
	}

	wmuA.Lock()
	gotWakesA := len(*wakesA)
	wmuA.Unlock()
	if gotWakesA != 0 {
		t.Fatalf("wake isolation violated: Host A woke %d times for remote Bot B", gotWakesA)
	}

	// Bot B replies as-bot and Host A reads the reply via GetHistory.
	if _, err := rtB.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "bug1-dm-pong",
		Actor:          contract.Actor{Kind: contract.Bot, ID: botB.MemberID, HostID: rtB.LocalHostID()},
		ConversationID: dmResp.ChannelID,
		Body:           "pong from Host B",
	}); err != nil {
		t.Fatalf("Bot B reply failed: %v", err)
	}
	hist, err := bridgeA.GetHistory(ctx, dmResp.ChannelID, "", 50)
	if err != nil {
		t.Fatalf("Host A GetHistory: %v", err)
	}
	items, _ := hist["items"].([]map[string]any)
	if len(items) != 2 || items[1]["text"] != "pong from Host B" {
		t.Fatalf("expected Bot B reply in Host A history, got %+v", items)
	}

	// Removing Bot B offboards it and removes it from Host A's active DM search.
	rtB.RemoveLocalBot(ctx, "pa-bot-b-new")
	afterDelRec := doIMReq(t, muxA, "GET", "/api/im/dm/search?q=Bot+B", nil, nil)
	var afterDel struct {
		DMs []im.DMSearchCandidate `json:"dms"`
	}
	_ = json.Unmarshal(afterDelRec.Body.Bytes(), &afterDel)
	for _, cand := range afterDel.DMs {
		if cand.Member.ID == botB.MemberID && cand.Member.Status == im.MemberStatusActive {
			t.Fatalf("expected offboarded Bot B not to remain active in search, got %+v", cand)
		}
	}
}

// --- Regression Test BUG-2: Create Channel Modal HTTP Contract & Auto-Published Initial Members ---

func TestDualHostRegressionBug2CreateChannelWithLocalAndRemoteBots(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_bug2")

	// Set up Host A with a real pa.Engine + imv2.PABridge HTTP mux (exact production route).
	dirA := t.TempDir()
	dbA, err := hostsqlite.Open(ctx, hostsqlite.Options{Path: filepath.Join(dirA, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open dbA: %v", err)
	}
	t.Cleanup(func() { _ = dbA.Close() })
	imStoreA, err := im.NewStore(ctx, dbA.Writer(), dbA.Reader())
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	paA, err := pa.NewEngine(pa.EngineOptions{DB: dbA, DataDir: dirA})
	if err != nil {
		t.Fatalf("NewEngine A: %v", err)
	}
	rtA, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dirA,
		LocalHostID:      im.DeriveDataDirProfileID(dirA),
		StandaloneHostID: im.DeriveDataDirProfileID(dirA),
		IMStore:          imStoreA,
		PAEngine:         paA,
		KeyStore:         &memKeyStore{},
	})
	if err != nil {
		t.Fatalf("NewRuntime A: %v", err)
	}
	t.Cleanup(func() { _ = rtA.Close(ctx) })
	bridgeA := rtA.NewPABridge()
	paA.SetUnifiedIMBridge(bridgeA)

	muxA := http.NewServeMux()
	rtA.RegisterRoutesWithOptions(muxA, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	paA.RegisterRoutes(muxA)

	// Enroll Host A first, then register a local bot that hasn't been manually published yet.
	if rec := doIMReq(t, muxA, "POST", "/api/im/enroll", map[string]any{
		"server_url":      srv.baseURL(),
		"enrollment_code": "CODE-CH-A",
		"device_label":    "Host A",
	}, nil); rec.Code != http.StatusCreated {
		t.Fatalf("enroll A: %d %s", rec.Code, rec.Body.String())
	}
	rtA.RegisterLocalBot(imv2.LocalBot{
		ID:          "local-unpub-bot",
		MemberID:    "bot_local-unpub-bot",
		Handle:      "localchanbot",
		DisplayName: "Local Chan Bot",
	})

	// POST /api/pa/channels with exact groupOperationSchemas.create payload.
	reqBody, _ := json.Marshal(map[string]any{
		"title":     "release-room",
		"clientKey": "ck-bug2-1",
		"memberIds": []string{"local-unpub-bot"},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(reqBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	muxA.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/channels expected 201 Created, got %d: %s", rec.Code, rec.Body.String())
	}

	// Validate EXACT strict @gian/shared groupOperationResults.create schema: {channelId, epoch, revision}.
	var raw map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode create channel response: %v", err)
	}
	if len(raw) != 3 {
		t.Fatalf("expected strict 3-field response {channelId,epoch,revision}, got %+v", raw)
	}
	chID, okID := raw["channelId"].(string)
	epoch, okEp := raw["epoch"].(string)
	rev, okRev := raw["revision"].(float64)
	if !okID || chID == "" || !okEp || epoch == "" || !okRev || rev < 0 || rev != float64(int(rev)) {
		t.Fatalf("response failed groupOperationResults.create strict schema: %+v", raw)
	}

	// Verify channel appears in directory with the local bot cleanly added as a member.
	dirItems, err := bridgeA.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	var found map[string]any
	for _, it := range dirItems {
		if it["channelId"] == chID {
			found = it
			break
		}
	}
	if found == nil || found["title"] != "release-room" || found["kind"] != "group" {
		t.Fatalf("created channel missing or malformed in directory: %+v", found)
	}
	members, _ := found["members"].([]map[string]any)
	hasBot := false
	for _, m := range members {
		if m["kind"] == "bot" && m["id"] == "local-unpub-bot" {
			hasBot = true
		}
	}
	if !hasBot {
		t.Fatalf("expected local bot in created channel members, got %+v", members)
	}
}

// --- Regression Test BUG-3: Cross-Host Attachments (Upload -> GetHistory -> Preview/Download) ---

func TestDualHostRegressionBug3CrossHostAttachmentsUploadHistoryDownload(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_bug3")
	hostA := newTestHostNode(t, srv, "dev_att_a", "Host A", "mem_shared_owner", "toyo", "Toyo", "att-a", "bot_att_a", "botatta", "Bot Att A")
	hostB := newTestHostNode(t, srv, "dev_att_b", "Host B", "mem_shared_owner", "toyo", "Toyo", "att-b", "bot_att_b", "botattb", "Bot Att B")

	// Create shared channel on Host A and join/read on Host B.
	created, err := hostA.bridge.CreateChannel(ctx, "attachments-room", []string{"bot_att_a", "bot_att_b"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	chID := created["channelId"].(string)

	// 1. Electron "+" picker non-image file path in context_items (exact dual-b scenario!).
	tmpDir := t.TempDir()
	txtBytes := []byte("Cross-host IM V2 attachment verification payload\nLine 2: 100% intact!\n")
	txtPath := filepath.Join(tmpDir, "im-v2-attachment-test.txt")
	if err := os.WriteFile(txtPath, txtBytes, 0o600); err != nil {
		t.Fatalf("write txt fixture: %v", err)
	}

	txtReceipt, err := hostA.bridge.PostMessage(ctx, chID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "",
		ClientKey: "att-txt-1",
		ContextItems: []map[string]any{
			{"id": "ctx-1", "type": "file", "name": "im-v2-attachment-test.txt", "path": txtPath},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage with local context_items file: %v", err)
	}
	txtEntryID := txtReceipt["entryId"].(string)

	// 2. Local image file in items (picked/dropped image on disk).
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 13, 'I', 'H', 'D', 'R', 1, 2, 3, 4}
	pngPath := filepath.Join(tmpDir, "diagram.png")
	if err := os.WriteFile(pngPath, pngBytes, 0o600); err != nil {
		t.Fatalf("write png fixture: %v", err)
	}
	imgReceipt, err := hostA.bridge.PostMessage(ctx, chID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "See diagram",
		ClientKey: "att-img-1",
		Items: []map[string]any{
			{"type": "localImage", "path": pngPath, "name": "diagram.png", "mime": "image/png", "size": len(pngBytes)},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage with localImage path: %v", err)
	}
	imgEntryID := imgReceipt["entryId"].(string)

	// 3. Clipboard upload via POST /api/pa/channels/{id}/attachments -> verify "path" returned -> PostMessage.
	clipBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 9, 8, 7, 6}
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	part, _ := mw.CreateFormFile("file", "Screenshot.png")
	_, _ = part.Write(clipBytes)
	_ = mw.Close()

	upReq := httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+chID+"/attachments", &mpBuf)
	upReq.SetPathValue("channelId", chID)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	hostA.bridge.HandleUploadAttachment(upRec, upReq, nil)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("HandleUploadAttachment: %d %s", upRec.Code, upRec.Body.String())
	}
	var upResp struct {
		ID   string `json:"id"`
		Ref  string `json:"ref"`
		Path string `json:"path"`
		Name string `json:"name"`
		Mime string `json:"mime"`
		Size int64  `json:"size"`
	}
	if err := json.Unmarshal(upRec.Body.Bytes(), &upResp); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}
	if upResp.Path == "" || upResp.Ref == "" {
		t.Fatalf("expected HandleUploadAttachment to return non-empty path and ref, got %+v", upResp)
	}
	clipReceipt, err := hostA.bridge.PostMessage(ctx, chID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "",
		ClientKey: "att-clip-1",
		Items: []map[string]any{
			{"type": "localImage", "path": upResp.Path, "name": upResp.Name, "mime": upResp.Mime, "size": upResp.Size},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage with uploaded clipboard image: %v", err)
	}
	clipEntryID := clipReceipt["entryId"].(string)

	// Host B fetches GetHistory and validates strict @gian/shared attachment projection + zero "[Attachment]" placeholder!
	histB, err := hostB.bridge.GetHistory(ctx, chID, "", 50)
	if err != nil {
		t.Fatalf("Host B GetHistory: %v", err)
	}
	itemsB, _ := histB["items"].([]map[string]any)
	if len(itemsB) != 3 {
		t.Fatalf("expected 3 messages on Host B, got %d: %+v", len(itemsB), itemsB)
	}

	byEntry := make(map[string]map[string]any, len(itemsB))
	for _, it := range itemsB {
		id, _ := it["id"].(string)
		byEntry[id] = it
	}

	validateAttachment := func(entryID, wantText, wantName, wantKind string) string {
		t.Helper()
		row := byEntry[entryID]
		if row == nil {
			t.Fatalf("entry %s missing from Host B history", entryID)
		}
		if gotText, _ := row["text"].(string); gotText != wantText {
			t.Fatalf("entry %s text mismatch: want %q got %q", entryID, wantText, gotText)
		}
		atts, _ := row["attachments"].([]map[string]any)
		if len(atts) != 1 {
			t.Fatalf("entry %s expected 1 attachment on Host B, got %+v", entryID, atts)
		}
		att := atts[0]
		// Strict @gian/shared conversations.ts schema: { ref, name, kind } ONLY.
		if len(att) != 3 {
			t.Fatalf("entry %s attachment must match strict {ref,name,kind}, got %+v", entryID, att)
		}
		ref, _ := att["ref"].(string)
		name, _ := att["name"].(string)
		kind, _ := att["kind"].(string)
		if ref == "" || name != wantName || kind != wantKind {
			t.Fatalf("entry %s unexpected attachment projection: %+v", entryID, att)
		}
		return ref
	}

	txtRef := validateAttachment(txtEntryID, "", "im-v2-attachment-test.txt", "file")
	imgRef := validateAttachment(imgEntryID, "See diagram", "diagram.png", "image")
	clipRef := validateAttachment(clipEntryID, "", "Screenshot.png", "image")

	// Host B downloads ALL 3 attachments via /api/pa/channels/{channelId}/entries/{entryId}/attachments/{ref}
	// and verifies exact byte-for-byte match & Content-Type!
	verifyDownload := func(entryID, ref, wantCTPrefix, wantDispPrefix string, wantBytes []byte) {
		t.Helper()
		dlReq := httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chID+"/entries/"+entryID+"/attachments/"+ref, nil)
		dlReq.SetPathValue("channelId", chID)
		dlReq.SetPathValue("entryId", entryID)
		dlReq.SetPathValue("ref", ref)
		dlRec := httptest.NewRecorder()
		hostB.bridge.HandleDownloadAttachment(dlRec, dlReq, nil)
		if dlRec.Code != http.StatusOK {
			t.Fatalf("Host B download %s failed: %d %s", ref, dlRec.Code, dlRec.Body.String())
		}
		if gotCT := dlRec.Header().Get("Content-Type"); !strings.HasPrefix(gotCT, wantCTPrefix) {
			t.Fatalf("Host B download %s Content-Type: want prefix %q got %q", ref, wantCTPrefix, gotCT)
		}
		if gotDisp := dlRec.Header().Get("Content-Disposition"); !strings.HasPrefix(gotDisp, wantDispPrefix) {
			t.Fatalf("Host B download %s Content-Disposition: want prefix %q got %q", ref, wantDispPrefix, gotDisp)
		}
		if !bytes.Equal(dlRec.Body.Bytes(), wantBytes) {
			t.Fatalf("Host B download %s bytes mismatch: want %d bytes got %d bytes", ref, len(wantBytes), dlRec.Body.Len())
		}
	}

	verifyDownload(txtEntryID, txtRef, "text/plain", "attachment;", txtBytes)
	verifyDownload(imgEntryID, imgRef, "image/png", "inline;", pngBytes)
	verifyDownload(clipEntryID, clipRef, "image/png", "inline;", clipBytes)
}

// --- Regression Test RETEST-1: Bidirectional Remote Bot Discovery (Both Directions Live Without Restart) ---

func TestDualHostRetestBidirectionalRemoteBotDiscovery(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_bidir_bots")

	startEnrolledHost := func(label string) (*imv2.Runtime, *http.ServeMux, *imv2.PABridge) {
		t.Helper()
		dir := t.TempDir()
		rt, err := imv2.NewRuntime(ctx, imv2.Options{
			DataDir:          dir,
			LocalHostID:      im.DeriveDataDirProfileID(dir),
			StandaloneHostID: im.DeriveDataDirProfileID(dir),
			KeyStore:         &memKeyStore{},
		})
		if err != nil {
			t.Fatalf("NewRuntime %s: %v", label, err)
		}
		t.Cleanup(func() { _ = rt.Close(context.Background()) })
		rt.Start(ctx)
		if _, err := rt.Enroll(ctx, im.EnrollInput{
			ServerURL:      srv.baseURL(),
			EnrollmentCode: "CODE-BIDIR-" + strings.ReplaceAll(label, " ", "-"),
			DeviceLabel:    label,
		}); err != nil {
			t.Fatalf("Enroll %s: %v", label, err)
		}
		waitUntil(t, 5*time.Second, label+" connected", func() bool {
			return rt.Status().ConnectionState == im.ConnConnected
		})
		mux := http.NewServeMux()
		rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
			BindHost:       "127.0.0.1",
			ExpectedOrigin: "http://127.0.0.1:8990",
		})
		return rt, mux, rt.NewPABridge()
	}

	rtA, muxA, bridgeA := startEnrolledHost("IM V2 Test 1")
	rtB, muxB, bridgeB := startEnrolledHost("IM V2 Test 2")

	// Both hosts create & auto-publish bots AFTER startup (no restart).
	rtA.SyncLocalBot(ctx, imv2.LocalBot{
		ID:          "bot-a-live",
		MemberID:    "bot_bot-a-live",
		Handle:      "bot-a",
		DisplayName: "Bot A",
	})
	rtB.SyncLocalBot(ctx, imv2.LocalBot{
		ID:          "bot-b-live",
		MemberID:    "bot_bot-b-live",
		Handle:      "bot-b",
		DisplayName: "Bot B",
	})

	botA, okA := rtA.LookupLocalBot("bot-a-live")
	botB, okB := rtB.LookupLocalBot("bot-b-live")
	if !okA || botA.MemberID == "bot_bot-a-live" || !okB || botB.MemberID == "bot_bot-b-live" {
		t.Fatalf("expected both bots published: botA=%+v botB=%+v", botA, botB)
	}

	assertDiscovers := func(hostLabel string, mux *http.ServeMux, bridge *imv2.PABridge, wantMemberID, wantName, wantHostLabel string) {
		t.Helper()
		// 1. GET /api/im/members live refresh
		memRec := doIMReq(t, mux, "GET", "/api/im/members", nil, nil)
		if memRec.Code != http.StatusOK {
			t.Fatalf("%s GET /api/im/members: %d %s", hostLabel, memRec.Code, memRec.Body.String())
		}
		var memResp im.MembersResponse
		if err := json.Unmarshal(memRec.Body.Bytes(), &memResp); err != nil {
			t.Fatalf("%s decode members: %v", hostLabel, err)
		}
		foundMem := false
		for _, m := range memResp.Members {
			if m.ID == wantMemberID && !m.IsLocal && m.DisplayName == wantName {
				foundMem = true
				break
			}
		}
		if !foundMem {
			t.Fatalf("%s GET /api/im/members did not find remote bot %s (%s): %+v", hostLabel, wantName, wantMemberID, memResp.Members)
		}

		// 2. GET /api/im/dm/search (empty query as StartDmDialog uses, AND query by host label!)
		for _, q := range []string{"", wantName, wantHostLabel} {
			rec := doIMReq(t, mux, "GET", "/api/im/dm/search?q="+strings.ReplaceAll(q, " ", "+"), nil, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s GET /api/im/dm/search?q=%q: %d %s", hostLabel, q, rec.Code, rec.Body.String())
			}
			var body struct {
				DMs []im.DMSearchCandidate `json:"dms"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("%s decode dm/search: %v", hostLabel, err)
			}
			found := false
			for _, d := range body.DMs {
				if d.Member.ID == wantMemberID && d.CanDM && !d.Member.IsLocal && d.Member.DisplayName == wantName {
					if d.Member.HostLabel == nil || *d.Member.HostLabel != wantHostLabel {
						t.Fatalf("%s expected host_label=%q, got %+v", hostLabel, wantHostLabel, d.Member.HostLabel)
					}
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("%s GET /api/im/dm/search?q=%q did not find remote bot %s (%s): %+v", hostLabel, q, wantName, wantMemberID, body.DMs)
			}
		}

		// 3. PABridge.ListRemoteBots + HasRemoteBot
		remoteBots, err := bridge.ListRemoteBots(ctx)
		if err != nil {
			t.Fatalf("%s ListRemoteBots: %v", hostLabel, err)
		}
		foundBridge := false
		for _, rb := range remoteBots {
			if rb["memberId"] == wantMemberID && rb["name"] == wantName && rb["environmentName"] == wantHostLabel {
				foundBridge = true
				break
			}
		}
		if !foundBridge {
			t.Fatalf("%s ListRemoteBots missing %s (%s): %+v", hostLabel, wantName, wantMemberID, remoteBots)
		}
		if !bridge.HasRemoteBot(ctx, wantMemberID) {
			t.Fatalf("%s HasRemoteBot(%s) returned false", hostLabel, wantMemberID)
		}
	}

	// Enable public DM visibility on both Bot A and Bot B so bidirectional remote DM discovery succeeds.
	if rec := doIMReq(t, muxA, "PUT", "/api/im/bots/bot-a-live/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host A enable public DM for Bot A: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doIMReq(t, muxB, "PUT", "/api/im/bots/bot-b-live/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B enable public DM for Bot B: %d %s", rec.Code, rec.Body.String())
	}

	// Host A (Test 1) discovers Host B's Bot B AND Host B (Test 2) discovers Host A's Bot A!
	assertDiscovers("Host A (Test 1)", muxA, bridgeA, botB.MemberID, "Bot B", "IM V2 Test 2")
	assertDiscovers("Host B (Test 2)", muxB, bridgeB, botA.MemberID, "Bot A", "IM V2 Test 1")

	// Open DM from Host A -> Bot B and verify Host A's directory resolves "Bot B" (never raw mem_ ID).
	dmRec := doIMReq(t, muxA, "POST", "/api/im/dm", map[string]any{"member_id": botB.MemberID}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host A POST /api/im/dm Bot B: %d %s", dmRec.Code, dmRec.Body.String())
	}
	dirItems, err := bridgeA.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("Host A ListDirectoryItems: %v", err)
	}
	foundDMTitle := false
	for _, item := range dirItems {
		if item["kind"] == "dm" && item["title"] == "Bot B" {
			foundDMTitle = true
			break
		}
	}
	if !foundDMTitle {
		t.Fatalf("expected Host A directory DM title to resolve to 'Bot B', got %+v", dirItems)
	}
}

// --- Regression Test RETEST-2: Full V2 Bot Wake -> MCP im.messages.send (X-Gian-As-Bot-Id) -> Receipt Done (Local DM, Remote DM, V2 Channel, & Failed Detail Surfacing) ---

func TestDualHostRetestBotWakeMCPImSendAndReceiptDone(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_retest_wake_mcp")

	// Host A owns Bot A with full PA Engine + MCP Dispatcher + IM V2 ChannelDriver (empty V1 SQLite tables!).
	dirA := t.TempDir()
	dbA, err := hostsqlite.Open(ctx, hostsqlite.Options{Path: filepath.Join(dirA, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open dbA: %v", err)
	}
	t.Cleanup(func() { _ = dbA.Close() })
	imStoreA, err := im.NewStore(ctx, dbA.Writer(), dbA.Reader())
	if err != nil {
		t.Fatalf("imStoreA: %v", err)
	}
	paA, err := pa.NewEngine(pa.EngineOptions{DB: dbA, DataDir: dirA})
	if err != nil {
		t.Fatalf("paA: %v", err)
	}
	credStoreA := mcp.NewCredentialStore(dbA, paA, nil)
	dispA, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          dbA,
		PA:          paA,
		Credentials: credStoreA,
	})
	if err != nil {
		t.Fatalf("dispA: %v", err)
	}

	if _, err := dbA.Writer().ExecContext(ctx, `
		INSERT INTO agents (id, name, plugin_id, executor, enabled) VALUES ('agent-codex', 'Codex', 'codex', 'codex', 1)
	`); err != nil {
		t.Fatalf("seed agent-codex: %v", err)
	}
	botAView, err := paA.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "retest-bot-a",
		Name:    "Bot A",
		AgentID: "agent-codex",
	})
	if err != nil {
		t.Fatalf("CreateBot Bot A: %v", err)
	}
	if err := paA.SetChannelEpochReady(ctx, botAView.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}

	var wakeMu sync.Mutex
	wakes := make(chan im.BotWakeRequest, 8)

	rtA, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dirA,
		LocalHostID:      im.DeriveDataDirProfileID(dirA),
		StandaloneHostID: im.DeriveDataDirProfileID(dirA),
		IMStore:          imStoreA,
		PAEngine:         paA,
		KeyStore:         &memKeyStore{},
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			wakeMu.Lock()
			wakes <- req
			wakeMu.Unlock()
			p := im.PhaseWorking
			return im.BotWakeResult{Phase: &p, StatusDetail: "working"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewRuntime A: %v", err)
	}
	t.Cleanup(func() { _ = rtA.Close(context.Background()) })

	v2DriverA := rtA.NewChannelDriver()
	dispA.SetIMRuntime(v2DriverA)
	paA.SetChannelDriver(v2DriverA)
	bridgeA := rtA.NewPABridge()
	paA.SetUnifiedIMBridge(bridgeA)
	rtA.RegisterLocalBot(imv2.LocalBot{
		ID:          botAView.ID,
		MemberID:    "bot_" + botAView.ID,
		Handle:      "bot-a",
		DisplayName: botAView.Name,
	})
	rtA.Start(ctx)
	if _, err := rtA.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.baseURL(),
		EnrollmentCode: "CODE-WAKE-A",
		DeviceLabel:    "IM V2 Test 1",
	}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}
	waitUntil(t, 5*time.Second, "rtA connected", func() bool {
		return rtA.Status().ConnectionState == im.ConnConnected
	})

	// Host B (remote Test 2) has no local bots, opens remote DM with Bot A.
	dirB := t.TempDir()
	rtB, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dirB,
		LocalHostID:      im.DeriveDataDirProfileID(dirB),
		StandaloneHostID: im.DeriveDataDirProfileID(dirB),
		KeyStore:         &memKeyStore{},
	})
	if err != nil {
		t.Fatalf("NewRuntime B: %v", err)
	}
	t.Cleanup(func() { _ = rtB.Close(context.Background()) })
	rtB.Start(ctx)
	if _, err := rtB.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.baseURL(),
		EnrollmentCode: "CODE-WAKE-B",
		DeviceLabel:    "IM V2 Test 2",
	}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}
	waitUntil(t, 5*time.Second, "rtB connected", func() bool {
		return rtB.Status().ConnectionState == im.ConnConnected
	})
	bridgeB := rtB.NewPABridge()

	pubBotA, ok := rtA.LookupLocalBot(botAView.ID)
	if !ok || pubBotA.MemberID == "bot_"+botAView.ID {
		t.Fatalf("expected Bot A published to remote server, got %+v", pubBotA)
	}

	issueBotActor := func(scope pa.SearchScope) mcp.Actor {
		t.Helper()
		cred, err := credStoreA.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
			SessionID:         botAView.SessionID,
			BotID:             botAView.ID,
			Role:              mcp.RolePABot,
			ChannelEpochReady: true,
			SearchScope:       scope,
		})
		if err != nil {
			t.Fatalf("issue cred: %v", err)
		}
		actor, err := credStoreA.AuthenticateBearer(ctx, "Bearer "+cred.Token)
		if err != nil {
			t.Fatalf("auth cred: %v", err)
		}
		return actor
	}

	completeRunningTurns := func() {
		t.Helper()
		if _, err := dbA.Writer().ExecContext(ctx, `UPDATE turns SET status = 'completed', completed_at = datetime('now') WHERE session_id = ? AND status = 'running'`, botAView.SessionID); err != nil {
			t.Fatalf("complete turns: %v", err)
		}
	}

	waitWake := func(label string) im.BotWakeRequest {
		t.Helper()
		select {
		case req := <-wakes:
			return req
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %s wake", label)
			return im.BotWakeRequest{}
		}
	}

	// Enable public DM on Host A's Bot A so Host B can open a cross-host DM with Bot A.
	muxA := http.NewServeMux()
	rtA.RegisterRoutesWithOptions(muxA, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	if rec := doIMReq(t, muxA, "PUT", "/api/im/bots/"+botAView.ID+"/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host A enable public DM for Bot A: %d %s", rec.Code, rec.Body.String())
	}

	// Open DM with Bot A from Host B (exact cross-host DM path) — shared with Host A as same owner!
	muxB := http.NewServeMux()
	rtB.RegisterRoutesWithOptions(muxB, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	dmRec := doIMReq(t, muxB, "POST", "/api/im/dm", map[string]any{"member_id": pubBotA.MemberID}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host B open DM with Bot A: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmResp struct {
		ChannelID string `json:"channelId"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmResp)
	dmID := dmResp.ChannelID

	// --- Case 1: Remote cross-host DM wake -> MCP im.messages.send (acting as Bot A) -> receipt done ---
	remotePost, err := bridgeB.PostMessage(ctx, dmID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "hello Bot A from remote Test 2",
		ClientKey: "retest-remote-dm-1",
	})
	if err != nil {
		t.Fatalf("Host B PostMessage: %v", err)
	}
	remoteMsgID, _ := remotePost["entryId"].(string)
	remoteWake := waitWake("remote DM")
	if remoteWake.Conversation.ID != dmID || remoteWake.BotMember.ID != pubBotA.MemberID {
		t.Fatalf("unexpected remote wake: %+v", remoteWake)
	}

	// Run live DM turn on Bot A, dispatch MCP im.messages.send acting as Bot A!
	if _, err := paA.SendBotMessage(ctx, botAView.ID, pa.BotMessageRequest{
		Text:       remoteWake.Message.Body,
		TurnSource: "dm",
		IMWake:     true,
	}); err != nil {
		t.Fatalf("SendBotMessage remote DM: %v", err)
	}
	dmActor := issueBotActor(pa.SearchScopeDM)
	sendRes := dispA.Dispatch(ctx, dmActor, "mcp-remote-dm-reply", "im.messages.send", map[string]any{
		"conversation_id": dmID,
		"text":            "reply from Bot A to remote DM",
	}, "idem-mcp-remote-dm-reply")
	if !sendRes.OK {
		t.Fatalf("MCP im.messages.send (remote DM) failed: %+v", sendRes)
	}
	completeRunningTurns()
	donePhase := im.PhaseDone
	rtA.UpdateReceipt(dmID, im.Receipt{MessageID: remoteMsgID, BotMemberID: pubBotA.MemberID, Phase: &donePhase}, "")

	// Verify Host B sees Bot A's reply and Host A's receipt is done!
	histB, err := bridgeB.GetHistory(ctx, dmID, "", 50)
	if err != nil {
		t.Fatalf("Host B GetHistory: %v", err)
	}
	itemsB, _ := histB["items"].([]map[string]any)
	if len(itemsB) != 2 || itemsB[1]["text"] != "reply from Bot A to remote DM" {
		t.Fatalf("expected Bot A reply in Host B remote DM history, got %+v", itemsB)
	}
	if author, _ := itemsB[1]["author"].(map[string]any); author["kind"] != "bot" || author["id"] != pubBotA.MemberID {
		t.Fatalf("expected reply attributed to Bot A (%s), got %+v", pubBotA.MemberID, author)
	}
	histA, err := bridgeA.GetHistory(ctx, dmID, "", 50)
	if err != nil {
		t.Fatalf("Host A GetHistory: %v", err)
	}
	itemsA, _ := histA["items"].([]map[string]any)
	if dels, _ := itemsA[0]["deliveries"].([]map[string]any); len(dels) != 1 || dels[0]["state"] != "done" {
		t.Fatalf("expected remote DM receipt state='done', got %+v", itemsA[0]["deliveries"])
	}

	// --- Case 2: Local DM wake -> MCP im.messages.send -> receipt done ---
	localPost, err := bridgeA.PostMessage(ctx, dmID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "hello Bot A from local Test 1",
		ClientKey: "retest-local-dm-1",
	})
	if err != nil {
		t.Fatalf("Host A PostMessage local DM: %v", err)
	}
	localMsgID, _ := localPost["entryId"].(string)
	localWake := waitWake("local DM")
	if _, err := paA.SendBotMessage(ctx, botAView.ID, pa.BotMessageRequest{
		Text:       localWake.Message.Body,
		TurnSource: "dm",
		IMWake:     true,
	}); err != nil {
		t.Fatalf("SendBotMessage local DM: %v", err)
	}
	localSendRes := dispA.Dispatch(ctx, dmActor, "mcp-local-dm-reply", "im.messages.send", map[string]any{
		"conversation_id": dmID,
		"text":            "reply from Bot A to local DM",
	}, "idem-mcp-local-dm-reply")
	if !localSendRes.OK {
		t.Fatalf("MCP im.messages.send (local DM) failed: %+v", localSendRes)
	}
	completeRunningTurns()
	rtA.UpdateReceipt(dmID, im.Receipt{MessageID: localMsgID, BotMemberID: pubBotA.MemberID, Phase: &donePhase}, "")

	// --- Case 3: V2 Channel MCP verification (im.messages.send & pa.channel.react work with EMPTY V1 SQLite tables!) ---
	createdChan, err := bridgeA.CreateChannel(ctx, "v2-mcp-channel", []string{botAView.ID})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	chID, _ := createdChan["channelId"].(string)
	chPost, err := bridgeA.PostMessage(ctx, chID, pa.UnifiedIMPostRequest{
		Action:          "post",
		Text:            "@bot-a please confirm in channel",
		MentionedBotIDs: []string{botAView.ID},
		ClientKey:       "retest-v2-chan-1",
	})
	if err != nil {
		t.Fatalf("PostMessage in V2 channel: %v", err)
	}
	chMsgID, _ := chPost["entryId"].(string)
	_ = waitWake("V2 channel")
	if _, err := paA.SendBotMessage(ctx, botAView.ID, pa.BotMessageRequest{
		Text:       "@bot-a please confirm in channel",
		TurnSource: "channel",
		ChannelID:  chID,
		Epoch:      "1",
		IMWake:     true,
	}); err != nil {
		t.Fatalf("SendBotMessage channel: %v", err)
	}
	chanActor := issueBotActor(pa.SearchScopeChannel)
	chanSendRes := dispA.Dispatch(ctx, chanActor, "mcp-v2-chan-send", "im.messages.send", map[string]any{
		"conversation_id": chID,
		"text":            "channel reply via IM V2 MCP",
	}, "idem-mcp-v2-chan-send")
	if !chanSendRes.OK {
		t.Fatalf("MCP im.messages.send in V2 channel MUST succeed without V1 SQLite rows, got %+v", chanSendRes)
	}
	chanReactRes := dispA.Dispatch(ctx, chanActor, "mcp-v2-chan-react", "pa.channel.react", map[string]any{
		"entry_id": chMsgID,
		"emoji":    "👍",
		"present":  true,
	}, "idem-mcp-v2-chan-react")
	if !chanReactRes.OK {
		t.Fatalf("MCP pa.channel.react in V2 channel MUST succeed without V1 SQLite rows, got %+v", chanReactRes)
	}
	completeRunningTurns()

	// --- Case 4: Failed receipt with Phase=PhaseFailed (Dispatch=nil) surfaces StatusDetail error & dispatchId ---
	failedPhase := im.PhaseFailed
	rtA.UpdateReceipt(chID, im.Receipt{
		MessageID:    chMsgID,
		BotMemberID:  pubBotA.MemberID,
		Phase:        &failedPhase,
		StatusDetail: "proxy rpc error -32000 (NATIVE_SESSION_NOT_FOUND)",
	}, "")
	chHist, err := bridgeA.GetHistory(ctx, chID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory chID: %v", err)
	}
	chItems, _ := chHist["items"].([]map[string]any)
	var foundFailed map[string]any
	for _, it := range chItems {
		if it["id"] == chMsgID {
			if dels, _ := it["deliveries"].([]map[string]any); len(dels) > 0 {
				foundFailed = dels[0]
			}
		}
	}
	if foundFailed == nil || foundFailed["state"] != "failed" || foundFailed["error"] != "proxy rpc error -32000 (NATIVE_SESSION_NOT_FOUND)" || foundFailed["dispatchId"] == "" {
		t.Fatalf("expected failed receipt to surface error & dispatchId, got %+v", foundFailed)
	}
}

func TestDualHost_BotMCPAttachmentPathsUploadAndDownload(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_mcp_att")
	hostA := newTestHostNode(t, srv, "dev_mcp_a", "Host A", "mem_shared_owner", "toyo", "Toyo", "mcp-a", "bot_mcp_a", "botmcpa", "Bot MCP A")
	hostB := newTestHostNode(t, srv, "dev_mcp_b", "Host B", "mem_shared_owner", "toyo", "Toyo", "mcp-b", "bot_mcp_b", "botmcpb", "Bot MCP B")

	created, err := hostA.bridge.CreateChannel(ctx, "mcp-attachments-room", []string{"bot_mcp_a", "bot_mcp_b"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	chID := created["channelId"].(string)

	tmpDir := t.TempDir()
	jpgBytes := []byte{
		0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01,
		0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9,
	}
	jpgPath := filepath.Join(tmpDir, "photo.jpg")
	if err := os.WriteFile(jpgPath, jpgBytes, 0o600); err != nil {
		t.Fatalf("write jpg fixture: %v", err)
	}
	txtBytes := []byte("Bot MCP attachment payload\nLine 2: verified!\n")
	txtPath := filepath.Join(tmpDir, "report.txt")
	if err := os.WriteFile(txtPath, txtBytes, 0o600); err != nil {
		t.Fatalf("write txt fixture: %v", err)
	}

	// Bot B on Host B sends both .jpg and .txt via MCP im.messages.send(attachment_paths).
	driverB := hostB.rt.NewChannelDriver()
	res, err := driverB.CallIM(ctx, "mcp-b", "", "im.messages.send", map[string]any{
		"conversation_id":  chID,
		"text":             "Attached photo and report",
		"attachment_paths": []any{jpgPath, txtPath},
	})
	if err != nil {
		t.Fatalf("Bot B CallIM im.messages.send with attachment_paths failed: %v", err)
	}
	resMap, _ := res.(map[string]any)
	msgRaw, err := json.Marshal(resMap["message"])
	if err != nil {
		t.Fatalf("marshal message response: %v", err)
	}
	var wireMsg map[string]any
	if err := json.Unmarshal(msgRaw, &wireMsg); err != nil {
		t.Fatalf("unmarshal message response: %v", err)
	}
	entryID, _ := wireMsg["id"].(string)
	if entryID == "" {
		t.Fatalf("expected message id in im.messages.send response, got %+v", res)
	}

	// Host A reads history via PABridge.GetHistory and verifies both attachments are projected cleanly.
	histA, err := hostA.bridge.GetHistory(ctx, chID, "", 50)
	if err != nil {
		t.Fatalf("Host A GetHistory: %v", err)
	}
	itemsA, _ := histA["items"].([]map[string]any)
	if len(itemsA) != 1 {
		t.Fatalf("expected 1 message in Host A history, got %d (%+v)", len(itemsA), itemsA)
	}
	row := itemsA[0]
	if gotID, _ := row["id"].(string); gotID != entryID {
		t.Fatalf("expected entry id %q, got %q", entryID, gotID)
	}
	atts, _ := row["attachments"].([]map[string]any)
	if len(atts) != 2 {
		t.Fatalf("expected 2 attachments in Host A history, got %+v", atts)
	}

	byName := make(map[string]map[string]any, len(atts))
	for _, att := range atts {
		if len(att) != 3 {
			t.Fatalf("attachment must match strict {ref,name,kind} with zero local path leakage, got %+v", att)
		}
		ref, _ := att["ref"].(string)
		name, _ := att["name"].(string)
		if ref == "" || strings.Contains(ref, tmpDir) || strings.Contains(name, tmpDir) {
			t.Fatalf("local disk path leaked into attachment projection: %+v", att)
		}
		byName[name] = att
	}

	jpgAtt := byName["photo.jpg"]
	if jpgAtt == nil || jpgAtt["kind"] != "image" {
		t.Fatalf("expected photo.jpg projected as kind='image', got %+v", jpgAtt)
	}
	txtAtt := byName["report.txt"]
	if txtAtt == nil || txtAtt["kind"] != "file" {
		t.Fatalf("expected report.txt projected as kind='file', got %+v", txtAtt)
	}

	// Host A downloads both attachments from remote Gian-IM and verifies exact bytes & Content-Type.
	verifyDownload := func(ref, wantCTPrefix string, wantBytes []byte) {
		t.Helper()
		dlReq := httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chID+"/entries/"+entryID+"/attachments/"+ref, nil)
		dlReq.SetPathValue("channelId", chID)
		dlReq.SetPathValue("entryId", entryID)
		dlReq.SetPathValue("ref", ref)
		dlRec := httptest.NewRecorder()
		hostA.bridge.HandleDownloadAttachment(dlRec, dlReq, nil)
		if dlRec.Code != http.StatusOK {
			t.Fatalf("Host A download %s failed: %d %s", ref, dlRec.Code, dlRec.Body.String())
		}
		if gotCT := dlRec.Header().Get("Content-Type"); !strings.HasPrefix(gotCT, wantCTPrefix) {
			t.Fatalf("Host A download %s Content-Type: want prefix %q got %q", ref, wantCTPrefix, gotCT)
		}
		if !bytes.Equal(dlRec.Body.Bytes(), wantBytes) {
			t.Fatalf("Host A download %s bytes mismatch: want %d bytes got %d bytes", ref, len(wantBytes), dlRec.Body.Len())
		}
	}
	verifyDownload(jpgAtt["ref"].(string), "image/jpeg", jpgBytes)
	verifyDownload(txtAtt["ref"].(string), "text/plain", txtBytes)

	// Empty text is allowed when attachment_paths is non-empty.
	if _, err := driverB.CallIM(ctx, "mcp-b", "", "im.messages.send", map[string]any{
		"conversation_id":  chID,
		"text":             "",
		"attachment_paths": []any{txtPath},
	}); err != nil {
		t.Fatalf("expected empty text with valid attachment_paths to succeed, got %v", err)
	}

	// Invalid / nonexistent / non-regular attachment_paths must fail cleanly with pa.ErrInvalidArgument.
	for _, tc := range []struct {
		name  string
		paths any
	}{
		{name: "nonexistent", paths: []any{filepath.Join(tmpDir, "missing.png")}},
		{name: "empty_entry", paths: []any{""}},
		{name: "directory", paths: []any{tmpDir}},
	} {
		_, err := driverB.CallIM(ctx, "mcp-b", "", "im.messages.send", map[string]any{
			"conversation_id":  chID,
			"text":             "should fail",
			"attachment_paths": tc.paths,
		})
		if !errors.Is(err, pa.ErrInvalidArgument) {
			t.Fatalf("case %s: expected pa.ErrInvalidArgument, got %v", tc.name, err)
		}
	}
}

// --- Regression Test: Simulated WAN Latency (150ms RTT, 10 Conversations, Cold < 2.0s, Warm < 100ms, Singleflight Coalescing) ---

func TestDualHostWANLatencySidebarAndSingleflight(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_wan_latency")
	// Seed 10 conversations using a fast setup host on the direct server first.
	seedHost := newTestHostNode(t, srv, "dev_seed", "Mac Seed", "mem_owner", "owner", "Owner", "bot-seed", "bot_seed", "bot-seed", "Bot Seed")
	peerBot := newTestHostNode(t, srv, "dev_peer", "Mac Peer", "mem_owner", "owner", "Owner", "bot-peer", "bot_peer", "bot-peer", "Bot Peer")
	if rec := doIMReq(t, peerBot.mux, "PUT", "/api/im/bots/bot-peer/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("enable public DM on bot-peer: %d %s", rec.Code, rec.Body.String())
	}

	seededConvIDs := make([]string, 0, 10)
	for i := 0; i < 9; i++ {
		created, err := seedHost.bridge.CreateChannel(ctx, fmt.Sprintf("WAN Channel %02d", i+1), []string{"bot_seed"})
		if err != nil {
			t.Fatalf("seed channel %d: %v", i+1, err)
		}
		if cid, _ := created["channelId"].(string); cid != "" {
			seededConvIDs = append(seededConvIDs, cid)
		}
	}
	dmSeedRec := doIMReq(t, seedHost.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_peer"}, nil)
	if dmSeedRec.Code != http.StatusOK {
		t.Fatalf("seed DM: %d %s", dmSeedRec.Code, dmSeedRec.Body.String())
	}
	var dmSeedOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmSeedRec.Body.Bytes(), &dmSeedOut)
	if dmSeedOut.ID != "" {
		seededConvIDs = append(seededConvIDs, dmSeedOut.ID)
	}

	// Wrap the server with artificial 150ms per-request WAN latency and count /v2/conversations hits.
	// Also simulate a slow human-member avatar download (2s) on /v1/members?kind=human to prove
	// sidebar and bot discovery never stall on large human profile payloads.
	var listConvHits atomic.Int64
	wanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2/conversations" && r.Method == http.MethodGet {
			listConvHits.Add(1)
		}
		delay := 150 * time.Millisecond
		if r.URL.Path == "/v1/members" && r.URL.Query().Get("kind") == "human" {
			delay = 2 * time.Second
		}
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
		srv.handler.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { wanSrv.Close() })

	makeWANHost := func(devID string) (*imv2.Runtime, *imv2.PABridge) {
		t.Helper()
		pair, err := im.GenerateIdentityKeyPair()
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		srv.registerDevice(&dualHostDevice{
			deviceID:    devID,
			deviceLabel: "WAN Mac",
			pubKey:      pair.PublicKey,
			owner:       contract.Actor{Kind: contract.Human, ID: "mem_owner", HostID: devID},
			ownerHandle: "owner",
			ownerName:   "Owner",
		})
		ks := &memKeyStore{pair: &pair}
		wanDir := t.TempDir()
		stateDB, err := sql.Open("sqlite3", filepath.Join(wanDir, "im-v2-state.db"))
		if err != nil {
			t.Fatalf("open state db %s: %v", devID, err)
		}
		if _, err := stateDB.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS host_joined_conversations (conversation_id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL)`); err != nil {
			_ = stateDB.Close()
			t.Fatalf("init host_joined_conversations %s: %v", devID, err)
		}
		for _, cid := range seededConvIDs {
			if _, err := stateDB.ExecContext(ctx, `INSERT OR IGNORE INTO host_joined_conversations(conversation_id, joined_at) VALUES(?, ?)`, cid, time.Now().UnixMilli()); err != nil {
				_ = stateDB.Close()
				t.Fatalf("seed host_joined_conversations %s: %v", cid, err)
			}
		}
		_ = stateDB.Close()
		rt, err := imv2.NewRuntime(ctx, imv2.Options{
			DataDir:           wanDir,
			LocalHostID:       devID,
			CompanyID:         srv.companyID,
			OwnerMemberID:     "mem_owner",
			RemoteURLOverride: wanSrv.URL,
			Account: &im.AccountRecord{
				State:             im.AccountStateEnrolled,
				ServerURL:         wanSrv.URL,
				DeviceID:          devID,
				DeviceLabel:       "WAN Mac",
				MemberID:          "mem_owner",
				MemberHandle:      "owner",
				MemberDisplayName: "Owner",
				CompanyID:         srv.companyID,
			},
			KeyStore: ks,
		})
		if err != nil {
			t.Fatalf("NewRuntime WAN %s: %v", devID, err)
		}
		t.Cleanup(func() { _ = rt.Close(context.Background()) })
		return rt, rt.NewPABridge()
	}

	// 1. Cold ListDirectoryItems over 150ms WAN RTT with 10 conversations MUST complete in < 2.0s.
	_, wanBridge := makeWANHost("dev_wan_cold")
	coldStart := time.Now()
	coldItems, err := wanBridge.ListDirectoryItems(ctx, 50)
	coldDur := time.Since(coldStart)
	if err != nil {
		t.Fatalf("cold ListDirectoryItems: %v", err)
	}
	if len(coldItems) != 10 {
		t.Fatalf("expected 10 conversations in cold directory, got %d", len(coldItems))
	}
	if coldDur >= 2*time.Second {
		t.Fatalf("cold ListDirectoryItems over 150ms WAN took %v (want < 2.0s; serial fan-out regression)", coldDur)
	}
	t.Logf("WAN 150ms RTT (10 convs): cold ListDirectoryItems = %v", coldDur)

	// 2. Warm ListDirectoryItems MUST complete in < 100ms.
	warmStart := time.Now()
	warmItems, err := wanBridge.ListDirectoryItems(ctx, 50)
	warmDur := time.Since(warmStart)
	if err != nil {
		t.Fatalf("warm ListDirectoryItems: %v", err)
	}
	if len(warmItems) != 10 {
		t.Fatalf("expected 10 conversations in warm directory, got %d", len(warmItems))
	}
	if warmDur >= 100*time.Millisecond {
		t.Fatalf("warm ListDirectoryItems took %v (want < 100ms)", warmDur)
	}
	t.Logf("WAN 150ms RTT (10 convs): warm ListDirectoryItems = %v", warmDur)

	// 3. 5 concurrent cold ListDirectoryItems calls MUST coalesce cleanly into 1 /v2/conversations call with zero lock stalls.
	listConvHits.Store(0)
	_, concBridge := makeWANHost("dev_wan_conc")
	const callers = 5
	var wg sync.WaitGroup
	errs := make([]error, callers)
	counts := make([]int, callers)
	concStart := time.Now()
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			items, lErr := concBridge.ListDirectoryItems(ctx, 50)
			errs[idx] = lErr
			counts[idx] = len(items)
		}(i)
	}
	wg.Wait()
	concDur := time.Since(concStart)
	for i := 0; i < callers; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent caller %d failed: %v", i, errs[i])
		}
		if counts[i] != 10 {
			t.Fatalf("concurrent caller %d got %d items, want 10", i, counts[i])
		}
	}
	if concDur >= 2*time.Second {
		t.Fatalf("5 concurrent cold ListDirectoryItems took %v (want < 2.0s)", concDur)
	}
	if hits := listConvHits.Load(); hits != 1 {
		t.Fatalf("expected singleflight to coalesce 5 concurrent callers into 1 GET /v2/conversations, got %d", hits)
	}
	t.Logf("WAN 150ms RTT (5 concurrent cold callers): elapsed=%v, GET /v2/conversations hits=%d", concDur, listConvHits.Load())
}

// --- Regression Test: Model A Default Bots (No Private / Local Only Blocker) + Bidirectional Cross-Host DM Wake & Reply ---

// --- Regression Test: Strict Per-Host Opt-In host_joined_conversations (Default Nothing Auto-Joined) ---

func TestDualHostOptInSidebarNothingAutoJoined(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_opt_in_join")
	// Same owner enrolled on Host A and Host B, each with its own local bot.
	hostA := newTestHostNode(t, srv, "dev_opt_a", "Mac A", "mem_owner", "toyo", "Toyo", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_opt_b", "Mac B", "mem_owner", "toyo", "Toyo", "botb", "bot_b", "botb", "Bot B")

	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 4*time.Second, "Host A and B connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected &&
			hostB.rt.Status().ConnectionState == im.ConnConnected
	})
	_, _ = hostA.rt.SyncRemoteMembers(ctx)
	_, _ = hostB.rt.SyncRemoteMembers(ctx)

	// 1. Host A creates a DM with Bot A (its own local bot) and a Channel #ch-a adding Host B's Bot B!
	dmRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host A open DM with Bot A: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmOut)
	dmID := dmOut.ID
	if dmID == "" {
		t.Fatalf("missing Host A DM ID: %s", dmRec.Body.String())
	}

	chCreated, err := hostA.bridge.CreateChannel(ctx, "ch-a", []string{"bot_a", "bot_b"})
	if err != nil {
		t.Fatalf("Host A CreateChannel #ch-a: %v", err)
	}
	chID, _ := chCreated["channelId"].(string)
	if chID == "" {
		t.Fatalf("missing channel ID: %+v", chCreated)
	}

	// Host A sends a message in the DM and in #ch-a mentioning Host B's Bot B (plus saves a later/draft/thread follow).
	dmMsgRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+dmID+"/messages", map[string]any{
		"body": "hello bot_a from Host A",
	}, nil)
	if dmMsgRec.Code != http.StatusCreated {
		t.Fatalf("Host A send DM msg: %d %s", dmMsgRec.Code, dmMsgRec.Body.String())
	}
	chMsgRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+chID+"/messages", map[string]any{
		"body":     "hey @botb please check this channel task",
		"mentions": []string{"bot_b"},
	}, nil)
	if chMsgRec.Code != http.StatusCreated {
		t.Fatalf("Host A send #ch-a msg: %d %s", chMsgRec.Code, chMsgRec.Body.String())
	}
	var chMsgOut struct {
		Message struct {
			ID string `json:"id"`
		} `json:"message"`
	}
	_ = json.Unmarshal(chMsgRec.Body.Bytes(), &chMsgOut)

	// Save later + draft + follow thread on Host A to verify NONE of them leak into Host B's unjoined sidebar/inbox!
	_ = doIMReq(t, hostA.mux, "POST", "/api/im/later", map[string]any{"conversation_id": chID, "message_id": chMsgOut.Message.ID, "saved": true}, nil)
	_ = doIMReq(t, hostA.mux, "PUT", "/api/im/drafts", map[string]any{"conversation_id": chID, "body": "draft on host A"}, nil)
	_ = doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+chID+"/threads/"+chMsgOut.Message.ID+"/follow", map[string]any{"following": true}, nil)

	// 2. CRITICAL BACKGROUND INVARIANT: Host B MUST STILL wake its local Bot B when mentioned in #ch-a
	// even though Host B has NOT joined #ch-a in its sidebar!
	waitUntil(t, 4*time.Second, "Host B wakes Bot B despite #ch-a not being joined on Host B", func() bool {
		return hostB.wakeCount() >= 1
	})
	bWakes := hostB.wakeSnapshot()
	if bWakes[0].LocalBotID != "botb" || bWakes[0].Conversation.ID != chID {
		t.Fatalf("unexpected Host B wake: %+v", bWakes)
	}
	if _, err := hostB.drv.CallIM(ctx, "botb", "", "im.messages.send", map[string]any{
		"conversation_id": chID,
		"text":            "Bot B reply while Host B sidebar stays unjoined @toyo",
		"mentioned_bot_ids": []string{},
	}); err != nil {
		t.Fatalf("Bot B reply in #ch-a: %v", err)
	}

	// 3. Verify Host A DOES see its own 2 conversations, while Host B's sidebar & inbox remain STRICTLY EMPTY!
	dirA, err := hostA.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("Host A ListDirectoryItems: %v", err)
	}
	if len(dirA) != 2 {
		t.Fatalf("Host A expected 2 joined conversations (DM + #ch-a), got %d: %+v", len(dirA), dirA)
	}

	dirB, err := hostB.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("Host B ListDirectoryItems: %v", err)
	}
	if len(dirB) != 0 {
		t.Fatalf("Host B ListDirectoryItems MUST be empty (nothing auto-joined), got %d: %+v", len(dirB), dirB)
	}

	convListB := doIMReq(t, hostB.mux, "GET", "/api/im/conversations", nil, nil)
	if convListB.Code != http.StatusOK {
		t.Fatalf("Host B GET /api/im/conversations: %d %s", convListB.Code, convListB.Body.String())
	}
	var convRespB im.ConversationsResponse
	_ = json.Unmarshal(convListB.Body.Bytes(), &convRespB)
	if len(convRespB.Conversations) != 0 {
		t.Fatalf("Host B /api/im/conversations MUST be empty, got %+v", convRespB.Conversations)
	}

	followedB, err := hostB.bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("Host B ListFollowedThreads: %v", err)
	}
	if items, _ := followedB["items"].([]map[string]any); len(items) != 0 {
		t.Fatalf("Host B ListFollowedThreads MUST be empty, got %+v", items)
	}

	laterB := doIMReq(t, hostB.mux, "GET", "/api/im/later", nil, nil)
	var laterRespB struct {
		Items []im.LaterItem `json:"items"`
	}
	_ = json.Unmarshal(laterB.Body.Bytes(), &laterRespB)
	if len(laterRespB.Items) != 0 {
		t.Fatalf("Host B /api/im/later MUST be empty, got %+v", laterRespB.Items)
	}

	draftsB := doIMReq(t, hostB.mux, "GET", "/api/im/drafts", nil, nil)
	var draftsRespB struct {
		Drafts []im.Draft `json:"drafts"`
	}
	_ = json.Unmarshal(draftsB.Body.Bytes(), &draftsRespB)
	if len(draftsRespB.Drafts) != 0 {
		t.Fatalf("Host B /api/im/drafts MUST be empty, got %+v", draftsRespB.Drafts)
	}

	homeB := doIMReq(t, hostB.mux, "GET", "/api/im/home", nil, nil)
	var homeRespB struct {
		Items []im.HomeItem `json:"items"`
	}
	_ = json.Unmarshal(homeB.Body.Bytes(), &homeRespB)
	if len(homeRespB.Items) != 0 {
		t.Fatalf("Host B /api/im/home MUST be empty, got %+v", homeRespB.Items)
	}

	// 4. Browse Channels on Host B MUST discover #ch-a with joined=false!
	browseRec := doIMReq(t, hostB.mux, "GET", "/api/im/channels/browse", nil, nil)
	if browseRec.Code != http.StatusOK {
		t.Fatalf("Host B GET /api/im/channels/browse: %d %s", browseRec.Code, browseRec.Body.String())
	}
	var browseResp struct {
		Channels []im.ChannelSearchResult `json:"channels"`
	}
	_ = json.Unmarshal(browseRec.Body.Bytes(), &browseResp)
	foundCh := false
	for _, c := range browseResp.Channels {
		if c.Conversation.ID == chID {
			foundCh = true
			if c.Joined {
				t.Fatalf("Host B browse expected #ch-a joined=false before explicit Join, got true")
			}
		}
	}
	if !foundCh {
		t.Fatalf("Host B browse did not discover #ch-a (%s): %+v", chID, browseResp.Channels)
	}

	// 5. Host B explicitly clicks Join on #ch-a -> MUST succeed idempotently even though Owner is already a cloud member!
	joinRec := doIMReq(t, hostB.mux, "POST", "/api/im/conversations/"+chID+"/join", map[string]any{}, nil)
	if joinRec.Code != http.StatusOK {
		t.Fatalf("Host B POST /api/im/conversations/%s/join failed: %d %s", chID, joinRec.Code, joinRec.Body.String())
	}
	dirB, err = hostB.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("Host B ListDirectoryItems after join: %v", err)
	}
	if len(dirB) != 1 || dirB[0]["channelId"] != chID {
		t.Fatalf("Host B expected only #ch-a after explicit Join, got %+v", dirB)
	}
	// Browse now shows joined=true on Host B.
	browseAfter := doIMReq(t, hostB.mux, "GET", "/api/im/channels/browse", nil, nil)
	var browseRespAfter struct {
		Channels []im.ChannelSearchResult `json:"channels"`
	}
	_ = json.Unmarshal(browseAfter.Body.Bytes(), &browseRespAfter)
	for _, c := range browseRespAfter.Channels {
		if c.Conversation.ID == chID && !c.Joined {
			t.Fatalf("Host B browse expected #ch-a joined=true after explicit Join")
		}
	}

	// 6. Host A enables public DM on Bot A, Host B explicitly joins the DM via Start DM,
	// then leaves BOTH the DM and #ch-a on Host B -> disappears from Host B's sidebar WITHOUT deleting cloud history!
	if rec := doIMReq(t, hostA.mux, "PUT", "/api/im/bots/bota/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host A set bota public: %d %s", rec.Code, rec.Body.String())
	}
	joinDMRec := doIMReq(t, hostB.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if joinDMRec.Code != http.StatusOK {
		t.Fatalf("Host B join DM with Bot A: %d %s", joinDMRec.Code, joinDMRec.Body.String())
	}
	dirB, _ = hostB.bridge.ListDirectoryItems(ctx, 50)
	if len(dirB) != 2 {
		t.Fatalf("Host B expected 2 joined conversations (#ch-a + DM), got %d: %+v", len(dirB), dirB)
	}

	// Leave DM on Host B
	if rec := doIMReq(t, hostB.mux, "POST", "/api/im/conversations/"+dmID+"/leave", map[string]any{}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B leave DM: %d %s", rec.Code, rec.Body.String())
	}
	// Leave #ch-a on Host B
	if rec := doIMReq(t, hostB.mux, "POST", "/api/im/conversations/"+chID+"/leave", map[string]any{}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B leave #ch-a: %d %s", rec.Code, rec.Body.String())
	}

	dirB, _ = hostB.bridge.ListDirectoryItems(ctx, 50)
	if len(dirB) != 0 {
		t.Fatalf("Host B expected empty sidebar after leaving DM and #ch-a, got %+v", dirB)
	}
	// Cloud history MUST remain intact on Host A and when Host B re-joins the DM!
	histA, err := hostA.rt.Client().ListMessages(ctx, dmID, "")
	if err != nil || len(histA) == 0 {
		t.Fatalf("expected cloud DM history intact after Host B leave, err=%v msgs=%+v", err, histA)
	}
	rejoinDM := doIMReq(t, hostB.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if rejoinDM.Code != http.StatusOK {
		t.Fatalf("Host B re-join DM after leave: %d %s", rejoinDM.Code, rejoinDM.Body.String())
	}
	histB, err := hostB.rt.Client().ListMessages(ctx, dmID, "")
	if err != nil || len(histB) == 0 || histB[0].Body != "hello bot_a from Host A" {
		t.Fatalf("expected full DM cloud history upon re-join on Host B, err=%v msgs=%+v", err, histB)
	}
}

// --- Regression Test: Real Per-Bot dm_visibility ("private" / "public") Remote-DM Gate ---

func TestDualHostBotDMVisibilityFlagControlsRemoteDMOnly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_bot_dm_flag")

	type flagHost struct {
		dir    string
		rt     *imv2.Runtime
		mux    *http.ServeMux
		bridge *imv2.PABridge
		botID  string
		wakes  *[]im.BotWakeRequest
		wakeMu *sync.Mutex
	}

	makeHost := func(hostLabel, botName string) *flagHost {
		t.Helper()
		dir := t.TempDir()
		db, err := hostsqlite.Open(ctx, hostsqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open db %s: %v", hostLabel, err)
		}
		t.Cleanup(func() { _ = db.Close() })
		imStore, err := im.NewStore(ctx, db.Writer(), db.Reader())
		if err != nil {
			t.Fatalf("imStore %s: %v", hostLabel, err)
		}
		paEng, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
		if err != nil {
			t.Fatalf("paEng %s: %v", hostLabel, err)
		}
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO agents (id, name, plugin_id, executor, enabled) VALUES ('agent-codex', 'Codex', 'codex', 'codex', 1)
		`); err != nil {
			t.Fatalf("seed agent-codex %s: %v", hostLabel, err)
		}
		botID := "pa-" + strings.ToLower(strings.ReplaceAll(botName, " ", "-"))
		if _, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
			ID:      botID,
			Name:    botName,
			AgentID: "agent-codex",
		}); err != nil {
			t.Fatalf("CreateBot %s: %v", botName, err)
		}

		var wakeMu sync.Mutex
		var wakes []im.BotWakeRequest
		var rt *imv2.Runtime
		rt, err = imv2.NewRuntime(ctx, imv2.Options{
			DataDir:  dir,
			IMStore:  imStore,
			PAEngine: paEng,
			KeyStore: &memKeyStore{},
			WakeFunc: func(wCtx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
				wakeMu.Lock()
				wakes = append(wakes, req)
				wakeMu.Unlock()
				botActor := contract.Actor{Kind: contract.Bot, ID: req.BotMember.ID, HostID: rt.LocalHostID()}
				_, _ = rt.Client().SendMessage(wCtx, contract.SendMessageCmd{
					ClientMsgID:    "reply-" + req.Message.ID + "-" + req.BotMember.ID,
					Actor:          botActor,
					ConversationID: req.Conversation.ID,
					Body:           "OK from " + botName,
				})
				done := im.PhaseDone
				return im.BotWakeResult{Phase: &done}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewRuntime %s: %v", hostLabel, err)
		}
		t.Cleanup(func() { _ = rt.Close(context.Background()) })
		rt.Start(ctx)

		mux := http.NewServeMux()
		rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
			BindHost:       "127.0.0.1",
			ExpectedOrigin: "http://127.0.0.1:8990",
		})
		if _, err := rt.Enroll(ctx, im.EnrollInput{
			ServerURL:      srv.baseURL(),
			EnrollmentCode: "dm-flag-code-" + botID,
			DeviceLabel:    hostLabel,
		}); err != nil {
			t.Fatalf("Enroll %s: %v", hostLabel, err)
		}
		return &flagHost{dir: dir, rt: rt, mux: mux, bridge: rt.NewPABridge(), botID: botID, wakes: &wakes, wakeMu: &wakeMu}
	}

	hostA := makeHost("Mac Host A", "Bot A")
	hostB := makeHost("Mac Host B", "Bot B")

	botA, okA := hostA.rt.LookupLocalBot(hostA.botID)
	if !okA || botA.MemberID == "bot_"+hostA.botID {
		t.Fatalf("expected Bot A published with server ID: %+v", botA)
	}

	// 1. Bot A starts PRIVATE by default (no mode:"auto").
	polRec := doIMReq(t, hostA.mux, "GET", "/api/im/bots/"+hostA.botID+"/dm-policy", nil, nil)
	if polRec.Code != http.StatusOK {
		t.Fatalf("GET dm-policy: %d %s", polRec.Code, polRec.Body.String())
	}
	var polResp struct {
		Policy map[string]any `json:"policy"`
	}
	_ = json.Unmarshal(polRec.Body.Bytes(), &polResp)
	if polResp.Policy["dm_visibility"] != "private" {
		t.Fatalf("expected default dm_visibility=private, got %+v", polResp.Policy)
	}
	if _, hasMode := polResp.Policy["mode"]; hasMode {
		t.Fatalf("expected no disabled mode:auto shim, got %+v", polResp.Policy)
	}
	srv.mu.RLock()
	wmA := srv.members[botA.MemberID]
	srv.mu.RUnlock()
	var metaA map[string]any
	_ = json.Unmarshal(wmA.Metadata, &metaA)
	if metaA["dm_visibility"] != "private" {
		t.Fatalf("expected Gian-IM Bot A metadata dm_visibility=private, got %+v", metaA)
	}

	// 2. Host A (owning host) CAN ALWAYS DM its own private Bot A, and messages sync to cloud!
	ownDMRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"bot_id": hostA.botID}, nil)
	if ownDMRec.Code != http.StatusOK {
		t.Fatalf("Host A DM own private Bot A failed: %d %s", ownDMRec.Code, ownDMRec.Body.String())
	}
	var ownDMOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(ownDMRec.Body.Bytes(), &ownDMOut)
	if sendRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+ownDMOut.ID+"/messages", map[string]any{
		"body": "private bot message synced to cloud",
	}, nil); sendRec.Code != http.StatusCreated {
		t.Fatalf("Host A send to own private Bot A DM failed: %d %s", sendRec.Code, sendRec.Body.String())
	}
	waitUntil(t, 3*time.Second, "Bot A replies in own DM synced to cloud", func() bool {
		msgs, err := hostA.rt.Client().ListMessages(ctx, ownDMOut.ID, "")
		return err == nil && len(msgs) >= 2
	})

	// 3. Host B sees Bot A with can_dm=false and POST /api/im/dm from Host B returns 403 Forbidden!
	searchB1 := doIMReq(t, hostB.mux, "GET", "/api/im/dm/search?q=", nil, nil)
	if searchB1.Code != http.StatusOK {
		t.Fatalf("Host B dm/search: %d %s", searchB1.Code, searchB1.Body.String())
	}
	var searchOut1 struct {
		DMs []im.DMSearchCandidate `json:"dms"`
	}
	_ = json.Unmarshal(searchB1.Body.Bytes(), &searchOut1)
	foundPrivate := false
	for _, d := range searchOut1.DMs {
		if d.Member.ID == botA.MemberID {
			foundPrivate = true
			if d.CanDM {
				t.Fatalf("Host B expected can_dm=false for private remote Bot A, got true: %+v", d)
			}
		}
	}
	if !foundPrivate {
		t.Fatalf("Host B dm/search missing Bot A (%s): %+v", botA.MemberID, searchOut1.DMs)
	}
	remoteBotsB1, _ := hostB.bridge.ListRemoteBots(ctx)
	for _, rb := range remoteBotsB1 {
		if rb["memberId"] == botA.MemberID {
			if rb["dmVisibility"] != "private" || rb["canDm"] != false {
				t.Fatalf("Host B ListRemoteBots expected dmVisibility=private canDm=false, got %+v", rb)
			}
		}
	}

	blockedRec := doIMReq(t, hostB.mux, "POST", "/api/im/dm", map[string]any{"member_id": botA.MemberID}, nil)
	if blockedRec.Code != http.StatusForbidden {
		t.Fatalf("expected Host B POST /api/im/dm for private Bot A to return 403, got %d %s", blockedRec.Code, blockedRec.Body.String())
	}
	blockedByConvID := doIMReq(t, hostB.mux, "POST", "/api/im/dm/join", map[string]any{"conversation_id": ownDMOut.ID}, nil)
	if blockedByConvID.Code != http.StatusForbidden {
		t.Fatalf("expected Host B POST /api/im/dm/join by conversation_id for private Bot A to return 403, got %d %s", blockedByConvID.Code, blockedByConvID.Body.String())
	}

	// 4. Host A toggles PUT /api/im/bots/{id}/dm-policy -> "public" -> syncs metadata immediately!
	pubRec := doIMReq(t, hostA.mux, "PUT", "/api/im/bots/"+hostA.botID+"/dm-policy", map[string]any{"dm_visibility": "public"}, nil)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("Host A PUT dm-policy public: %d %s", pubRec.Code, pubRec.Body.String())
	}
	srv.mu.RLock()
	wmAPub := srv.members[botA.MemberID]
	srv.mu.RUnlock()
	var metaAPub map[string]any
	_ = json.Unmarshal(wmAPub.Metadata, &metaAPub)
	if metaAPub["dm_visibility"] != "public" {
		t.Fatalf("expected Gian-IM Bot A metadata updated to dm_visibility=public, got %+v", metaAPub)
	}

	// 5. Host B now sees can_dm=true, CAN open/join DM with Bot A, sees cloud history, and wakes Bot A!
	searchB2 := doIMReq(t, hostB.mux, "GET", "/api/im/dm/search?q=", nil, nil)
	var searchOut2 struct {
		DMs []im.DMSearchCandidate `json:"dms"`
	}
	_ = json.Unmarshal(searchB2.Body.Bytes(), &searchOut2)
	foundPublic := false
	for _, d := range searchOut2.DMs {
		if d.Member.ID == botA.MemberID && d.CanDM {
			foundPublic = true
		}
	}
	if !foundPublic {
		t.Fatalf("Host B expected can_dm=true after Bot A toggled public: %+v", searchOut2.DMs)
	}

	openBRec := doIMReq(t, hostB.mux, "POST", "/api/im/dm", map[string]any{"member_id": botA.MemberID}, nil)
	if openBRec.Code != http.StatusOK {
		t.Fatalf("Host B POST /api/im/dm after public toggle failed: %d %s", openBRec.Code, openBRec.Body.String())
	}
	var openBOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(openBRec.Body.Bytes(), &openBOut)
	if openBOut.ID != ownDMOut.ID {
		t.Fatalf("expected Host B to join the same synced cloud DM %q, got %q", ownDMOut.ID, openBOut.ID)
	}
	if sendBRec := doIMReq(t, hostB.mux, "POST", "/api/im/conversations/"+openBOut.ID+"/messages", map[string]any{
		"body": "hello Bot A from Host B now public",
	}, nil); sendBRec.Code != http.StatusCreated {
		t.Fatalf("Host B send DM to Bot A: %d %s", sendBRec.Code, sendBRec.Body.String())
	}
	waitUntil(t, 4*time.Second, "Host A wakes Bot A and replies to Host B", func() bool {
		msgs, err := hostB.rt.Client().ListMessages(ctx, openBOut.ID, "")
		if err != nil {
			return false
		}
		for _, m := range msgs {
			if m.Sender.ID == botA.MemberID && m.Body == "OK from Bot A" && len(msgs) >= 4 {
				return true
			}
		}
		return false
	})

	// 6. Host A toggles back to "private" -> persists & blocks new remote DM join from Host B again!
	privRec := doIMReq(t, hostA.mux, "PUT", "/api/im/bots/"+hostA.botID+"/dm-policy", map[string]any{"dm_visibility": "private"}, nil)
	if privRec.Code != http.StatusOK {
		t.Fatalf("Host A PUT dm-policy private: %d %s", privRec.Code, privRec.Body.String())
	}
	polCheck := doIMReq(t, hostA.mux, "GET", "/api/im/bots/"+hostA.botID+"/dm-policy", nil, nil)
	if !strings.Contains(polCheck.Body.String(), `"dm_visibility":"private"`) {
		t.Fatalf("expected persisted private dm_visibility on GET, got %s", polCheck.Body.String())
	}
	reblocked := doIMReq(t, hostB.mux, "POST", "/api/im/dm", map[string]any{"member_id": botA.MemberID}, nil)
	if reblocked.Code != http.StatusForbidden {
		t.Fatalf("expected Host B POST /api/im/dm blocked (403) after toggling back to private, got %d %s", reblocked.Code, reblocked.Body.String())
	}
}

// --- Regression Test: V2 Human -> Bot Wake Image Attachment Forwarding ---

func TestDualHostWakeImageAttachmentForwarding(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_wake_images")
	hostA := newTestHostNode(t, srv, "dev_img_a", "Mac A", "mem_owner", "toyo", "Toyo", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_img_b", "Mac B", "mem_owner", "toyo", "Toyo", "botb", "bot_b", "botb", "Bot B")
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B set botb public: %d %s", rec.Code, rec.Body.String())
	}

	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 4*time.Second, "Host A and B connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected &&
			hostB.rt.Status().ConnectionState == im.ConnConnected
	})

	// Host A opens DM with Host B's Bot B and sends a message carrying an image attachment.
	dmRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host A open DM with bot_b: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmOut)
	dmID := dmOut.ID

	// Minimal valid 1x1 PNG bytes.
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}
	srcPNG := filepath.Join(t.TempDir(), "diagram.png")
	if err := os.WriteFile(srcPNG, pngBytes, 0o600); err != nil {
		t.Fatalf("write temp png: %v", err)
	}

	if _, err := hostA.bridge.PostMessage(ctx, dmID, pa.UnifiedIMPostRequest{
		Action: "post",
		Text:   "please inspect this diagram",
		Items: []map[string]any{
			{
				"type": "localImage",
				"path": srcPNG,
				"name": "diagram.png",
				"mime": "image/png",
				"size": len(pngBytes),
			},
		},
	}); err != nil {
		t.Fatalf("Host A PostMessage with image: %v", err)
	}

	// Host B MUST wake Bot B with the downloaded local image in req.Items AND [Attachment: image/png (...)] in body!
	waitUntil(t, 4*time.Second, "Host B wakes Bot B with downloaded image attachment", func() bool {
		return hostB.wakeCount() >= 1
	})
	wakes := hostB.wakeSnapshot()
	if len(wakes) != 1 {
		t.Fatalf("expected 1 wake on Host B, got %d", len(wakes))
	}
	wake := wakes[0]
	if len(wake.Items) != 1 {
		t.Fatalf("expected 1 wake attachment item, got %+v", wake.Items)
	}
	item := wake.Items[0]
	if item["type"] != "localImage" {
		t.Fatalf("expected wake item type=localImage, got %+v", item)
	}
	if item["mime"] != "image/png" {
		t.Fatalf("expected wake item mime=image/png, got %+v", item)
	}
	localPath, _ := item["path"].(string)
	if localPath == "" || !strings.Contains(localPath, "im-v2-attachments") {
		t.Fatalf("expected downloaded localPath under im-v2-attachments, got %q", localPath)
	}
	gotBytes, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatalf("read downloaded wake image %q: %v", localPath, err)
	}
	if !bytes.Equal(gotBytes, pngBytes) {
		t.Fatalf("downloaded wake image bytes mismatch: got %d want %d", len(gotBytes), len(pngBytes))
	}
	wantNote := fmt.Sprintf("[Attachment: image/png (%s)]", localPath)
	if !strings.Contains(wake.Message.Body, wantNote) {
		t.Fatalf("expected wake message body to contain %q, got %q", wantNote, wake.Message.Body)
	}
}

func TestDualHostWakeLargeImageAttachmentDoesNotCancelMidRead(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := newDualHostServer(t, "comp_wake_large_images")
	hostA := newTestHostNode(t, srv, "dev_limg_a", "Mac A", "mem_owner", "toyo", "Toyo", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_limg_b", "Mac B", "mem_owner", "toyo", "Toyo", "botb", "bot_b", "botb", "Bot B")
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B set botb public: %d %s", rec.Code, rec.Body.String())
	}

	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 4*time.Second, "Host A and B connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected &&
			hostB.rt.Status().ConnectionState == im.ConnConnected
	})

	dmRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("Host A open DM with bot_b: %d %s", dmRec.Code, dmRec.Body.String())
	}
	var dmOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(dmRec.Body.Bytes(), &dmOut)
	dmID := dmOut.ID

	// Build a >64 KiB PNG payload (far larger than Go's 4096-byte HTTP read buffer)
	// so premature context cancellation before io.ReadAll reliably reproduces "context canceled".
	pngHeader := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89,
	}
	largePNG := make([]byte, 0, 96*1024)
	largePNG = append(largePNG, pngHeader...)
	for len(largePNG) < 96*1024 {
		largePNG = append(largePNG, byte(len(largePNG)%251))
	}
	srcPNG := filepath.Join(t.TempDir(), "screenshot-large.png")
	if err := os.WriteFile(srcPNG, largePNG, 0o600); err != nil {
		t.Fatalf("write large temp png: %v", err)
	}

	if _, err := hostA.bridge.PostMessage(ctx, dmID, pa.UnifiedIMPostRequest{
		Action: "post",
		Text:   "please inspect this large screenshot",
		Items: []map[string]any{
			{
				"type": "localImage",
				"path": srcPNG,
				"name": "screenshot-large.png",
				"mime": "image/png",
				"size": len(largePNG),
			},
		},
	}); err != nil {
		t.Fatalf("Host A PostMessage with large image: %v", err)
	}

	waitUntil(t, 4*time.Second, "Host B wakes Bot B with full large image attachment", func() bool {
		return hostB.wakeCount() >= 1
	})
	wakes := hostB.wakeSnapshot()
	if len(wakes) != 1 || len(wakes[0].Items) != 1 {
		t.Fatalf("expected 1 wake with 1 attachment item, got wakes=%+v", wakes)
	}
	localPath, _ := wakes[0].Items[0]["path"].(string)
	gotBytes, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatalf("read downloaded large wake image %q: %v", localPath, err)
	}
	if !bytes.Equal(gotBytes, largePNG) {
		t.Fatalf("large wake image bytes mismatch: got %d want %d", len(gotBytes), len(largePNG))
	}
}

func TestDualHostDisconnectPauseQueuesOfflineAndReconnectFlushesFIFO(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_pause_resume")
	// Same owner enrolled on Host A and Host B so Host B can observe the synced DM.
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_owner", "owner", "Owner", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_owner", "owner", "Owner", "botb", "bot_b", "botb", "Bot B")
	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 4*time.Second, "Host A initial connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected
	})
	waitUntil(t, 4*time.Second, "Host B initial connected", func() bool {
		return hostB.rt.Status().ConnectionState == im.ConnConnected
	})
	_, _ = hostA.rt.SyncRemoteMembers(ctx)
	_, _ = hostB.rt.SyncRemoteMembers(ctx)

	// Open local DM (Owner + Bot A) and remote DM (Owner + Bot B, after enabling public DM on Host B), then warm snapshots.
	if rec := doIMReq(t, hostB.mux, "PUT", "/api/im/bots/botb/dm-policy", map[string]any{"dm_visibility": "public"}, nil); rec.Code != http.StatusOK {
		t.Fatalf("Host B enable public DM for botb: %d %s", rec.Code, rec.Body.String())
	}
	localRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_a"}, nil)
	if localRec.Code != http.StatusOK {
		t.Fatalf("open local DM: %d %s", localRec.Code, localRec.Body.String())
	}
	var localDM struct{ ID string }
	_ = json.Unmarshal(localRec.Body.Bytes(), &localDM)

	remoteRec := doIMReq(t, hostA.mux, "POST", "/api/im/dm", map[string]any{"peer_member_id": "bot_b"}, nil)
	if remoteRec.Code != http.StatusOK {
		t.Fatalf("open remote DM: %d %s", remoteRec.Code, remoteRec.Body.String())
	}
	var remoteDM struct{ ID string }
	_ = json.Unmarshal(remoteRec.Body.Bytes(), &remoteDM)

	dirItems, err := hostA.bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems online: %v", err)
	}
	eligible := map[string]bool{}
	for _, it := range dirItems {
		cid, _ := it["channelId"].(string)
		ok, _ := it["canSendOffline"].(bool)
		eligible[cid] = ok
	}
	if !eligible[localDM.ID] || eligible[remoteDM.ID] {
		t.Fatalf("unexpected canSendOffline: local=%v remote=%v", eligible[localDM.ID], eligible[remoteDM.ID])
	}

	// 1. Host A clicks Disconnect (server stays online!).
	discRec := doIMReq(t, hostA.mux, "POST", "/api/im/disconnect", map[string]any{}, nil)
	if discRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/disconnect: %d %s", discRec.Code, discRec.Body.String())
	}
	stRec := doIMReq(t, hostA.mux, "GET", "/api/im/status", nil, nil)
	var st im.Status
	_ = json.Unmarshal(stRec.Body.Bytes(), &st)
	if st.ConnectionState != im.ConnDisconnected {
		t.Fatalf("expected status disconnected after Disconnect, got %+v", st)
	}

	// 2. While paused, remote DM MUST reject sends (read-only offline).
	if _, err := hostA.bridge.PostMessage(ctx, remoteDM.ID, pa.UnifiedIMPostRequest{
		Action:    "post",
		Text:      "should not send while paused",
		ClientKey: "pause-remote-reject",
	}); err == nil {
		t.Fatalf("expected paused send on remote DM to fail closed, but it succeeded")
	}

	// 3. While paused, local DM queues 2 messages as pending, wakes local Bot A, and NEVER hits server!
	for i, text := range []string{"paused msg 1", "paused msg 2"} {
		sendRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations/"+localDM.ID+"/messages", map[string]any{
			"body":          text,
			"client_msg_id": fmt.Sprintf("pause-fifo-%d", i+1),
		}, nil)
		if sendRec.Code != http.StatusCreated {
			t.Fatalf("paused local DM send %d: %d %s", i+1, sendRec.Code, sendRec.Body.String())
		}
		var out struct {
			Delivery string `json:"delivery"`
		}
		_ = json.Unmarshal(sendRec.Body.Bytes(), &out)
		if out.Delivery != string(im.DeliveryPending) {
			t.Fatalf("paused send %d expected delivery=pending, got %q (%s)", i+1, out.Delivery, sendRec.Body.String())
		}
	}

	if got := hostA.wakeCount(); got != 2 {
		t.Fatalf("expected 2 immediate offline wakes for local Bot A while paused, got %d", got)
	}
	offHist, err := hostA.bridge.GetHistory(ctx, localDM.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory while paused: %v", err)
	}
	offItems, _ := offHist["items"].([]map[string]any)
	if len(offItems) != 2 || offItems[0]["deliveryState"] != "pending" || offItems[1]["deliveryState"] != "pending" {
		t.Fatalf("expected 2 pending items in local history while paused, got %+v", offItems)
	}

	// Confirm the live remote server has NOT received either message yet!
	srvMsgs, err := hostB.rt.Client().ListMessages(ctx, localDM.ID, "")
	if err != nil {
		t.Fatalf("Host B ListMessages while Host A paused: %v", err)
	}
	if len(srvMsgs) != 0 {
		t.Fatalf("expected 0 messages on server while Host A paused, got %d: %+v", len(srvMsgs), srvMsgs)
	}

	// 4. Host A clicks Reconnect (NO restart!) -> returns to connected and flushes FIFO 1 -> 2.
	reconnRec := doIMReq(t, hostA.mux, "POST", "/api/im/reconnect", map[string]any{}, nil)
	if reconnRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/reconnect: %d %s", reconnRec.Code, reconnRec.Body.String())
	}

	waitUntil(t, 4*time.Second, "Host A status connected after Reconnect", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected
	})

	waitUntil(t, 4*time.Second, "Host B receives both FIFO messages after Reconnect", func() bool {
		msgs, mErr := hostB.rt.Client().ListMessages(ctx, localDM.ID, "")
		return mErr == nil && len(msgs) >= 2
	})

	finalSrvMsgs, err := hostB.rt.Client().ListMessages(ctx, localDM.ID, "")
	if err != nil {
		t.Fatalf("Host B final ListMessages: %v", err)
	}
	if len(finalSrvMsgs) != 2 {
		t.Fatalf("expected exactly 2 messages on server (zero duplicates), got %d: %+v", len(finalSrvMsgs), finalSrvMsgs)
	}
	if finalSrvMsgs[0].Body != "paused msg 1" || finalSrvMsgs[0].ClientMsgID != "pause-fifo-1" ||
		finalSrvMsgs[1].Body != "paused msg 2" || finalSrvMsgs[1].ClientMsgID != "pause-fifo-2" {
		t.Fatalf("FIFO order mismatch on server: %+v", finalSrvMsgs)
	}

	onHist, err := hostA.bridge.GetHistory(ctx, localDM.ID, "", 50)
	if err != nil {
		t.Fatalf("Host A GetHistory after Reconnect: %v", err)
	}
	onItems, _ := onHist["items"].([]map[string]any)
	if len(onItems) != 2 || onItems[0]["deliveryState"] != "sent" || onItems[1]["deliveryState"] != "sent" {
		t.Fatalf("expected 2 sent items on Host A after Reconnect, got %+v", onItems)
	}
	if onItems[0]["text"] != "paused msg 1" || onItems[1]["text"] != "paused msg 2" {
		t.Fatalf("FIFO order mismatch on Host A after Reconnect: %+v", onItems)
	}
}

func TestDualHostChannelBotToBotMentionWakeAndNoLoop(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_bot2bot_chan")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_owner", "owner", "Owner", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_owner", "owner", "Owner", "botb", "bot_b", "botb", "Bot B")
	hostA.rt.Start(ctx)
	hostB.rt.Start(ctx)
	waitUntil(t, 4*time.Second, "Host A initial connected", func() bool {
		return hostA.rt.Status().ConnectionState == im.ConnConnected
	})
	waitUntil(t, 4*time.Second, "Host B initial connected", func() bool {
		return hostB.rt.Status().ConnectionState == im.ConnConnected
	})
	_, _ = hostA.rt.SyncRemoteMembers(ctx)
	_, _ = hostB.rt.SyncRemoteMembers(ctx)

	// Create shared channel with Owner + Bot A (Host A) + Bot B (Host B).
	chRec := doIMReq(t, hostA.mux, "POST", "/api/im/conversations", map[string]any{
		"name":       "bot-collab",
		"member_ids": []string{"bot_a", "bot_b"},
	}, nil)
	if chRec.Code != http.StatusCreated {
		t.Fatalf("create shared channel: %d %s", chRec.Code, chRec.Body.String())
	}
	var chOut struct {
		Conversation struct {
			ID string `json:"id"`
		} `json:"conversation"`
	}
	_ = json.Unmarshal(chRec.Body.Bytes(), &chOut)
	if chOut.Conversation.ID == "" {
		t.Fatalf("missing channel ID: %s", chRec.Body.String())
	}
	convID := chOut.Conversation.ID

	// Warm channel membership cache on both hosts.
	if _, err := hostA.rt.RefreshMembers(ctx, convID); err != nil {
		t.Fatalf("Host A RefreshMembers: %v", err)
	}
	if _, err := hostB.rt.RefreshMembers(ctx, convID); err != nil {
		t.Fatalf("Host B RefreshMembers: %v", err)
	}

	// 1. Bot A (on Host A) posts in Channel via MCP im.messages.send mentioning Bot B (on Host B).
	drvA := hostA.rt.NewChannelDriver()
	if _, err := drvA.CallIM(ctx, "bota", "", "im.messages.send", map[string]any{
		"conversation_id":   convID,
		"text":              "hey @botb please check build status",
		"mentioned_bot_ids": []any{"bot_b"},
	}); err != nil {
		t.Fatalf("Bot A MCP im.messages.send: %v", err)
	}

	// ONLY Host B wakes Bot B; Host A must NOT wake Bot A.
	waitUntil(t, 4*time.Second, "Host B wakes Bot B on cross-host mention", func() bool {
		return hostB.wakeCount() == 1
	})
	time.Sleep(150 * time.Millisecond)
	if got := hostA.wakeCount(); got != 0 {
		t.Fatalf("expected Host A wakeCount=0 (never self-wake Bot A), got %d", got)
	}
	hostB.wakeMu.Lock()
	wakeB := hostB.wakes[0]
	hostB.wakeMu.Unlock()
	if wakeB.LocalBotID != "botb" || wakeB.Message.SenderMemberID != "bot_a" {
		t.Fatalf("unexpected Host B wake payload: %+v", wakeB)
	}

	// 2. Bot B replies in Channel WITHOUT mentioning Bot A -> zero further wakes (zero loop!).
	drvB := hostB.rt.NewChannelDriver()
	if _, err := drvB.CallIM(ctx, "botb", "", "im.messages.send", map[string]any{
		"conversation_id": convID,
		"text":            "build is green, all tests passed",
	}); err != nil {
		t.Fatalf("Bot B MCP im.messages.send reply: %v", err)
	}

	// Wait until Host A observes Bot B's reply via WS, then confirm zero further wakes on either host.
	waitUntil(t, 4*time.Second, "Host A observes Bot B reply", func() bool {
		msgs, err := hostA.rt.Client().ListMessages(ctx, convID, "")
		if err != nil {
			return false
		}
		for _, m := range msgs {
			if m.Sender.ID == "bot_b" && m.Body == "build is green, all tests passed" {
				return true
			}
		}
		return false
	})
	time.Sleep(200 * time.Millisecond)
	if gotA, gotB := hostA.wakeCount(), hostB.wakeCount(); gotA != 0 || gotB != 1 {
		t.Fatalf("expected zero loop after Bot B non-mention reply (HostA=0, HostB=1), got HostA=%d HostB=%d", gotA, gotB)
	}
}

func TestDualHostBotRenameSyncPropagatesToCompanyIM(t *testing.T) {
	ctx := context.Background()
	srv := newDualHostServer(t, "comp_rename_sync")
	hostA := newTestHostNode(t, srv, "dev_a", "Mac A", "mem_a", "alice", "Alice", "bota", "bot_a", "bota", "Bot A")
	hostB := newTestHostNode(t, srv, "dev_b", "Mac B", "mem_b", "bob", "Bob", "botb", "bot_b", "botb", "Bot B")

	// Rename Bot A on Host A (simulating PATCH /api/pa/bots/{id} -> pa:changed -> SyncLocalBot).
	hostA.rt.SyncLocalBot(ctx, imv2.LocalBot{
		ID:          "bota",
		MemberID:    "bot_bota",
		Handle:      "bota",
		DisplayName: "Bot A Prime",
	})

	// Verify server-side display_name updated via PATCH /v1/bots/{botId}.
	srv.mu.Lock()
	var serverName string
	for _, m := range srv.members {
		if m.ID == "bot_a" {
			serverName = m.DisplayName
			break
		}
	}
	srv.mu.Unlock()
	if serverName != "Bot A Prime" {
		t.Fatalf("Company IM server bot display_name = %q, want %q", serverName, "Bot A Prime")
	}

	// Host B refreshes remote directory and immediately sees the renamed Bot A.
	if _, err := hostB.rt.SyncRemoteMembers(ctx); err != nil {
		t.Fatalf("Host B SyncRemoteMembers: %v", err)
	}
	remoteBots, err := hostB.bridge.ListRemoteBots(ctx)
	if err != nil {
		t.Fatalf("Host B ListRemoteBots: %v", err)
	}
	found := false
	for _, rb := range remoteBots {
		if rb["remoteBotId"] == "bot_a" {
			found = true
			if rb["name"] != "Bot A Prime" {
				t.Fatalf("Host B remote bot name = %v, want Bot A Prime", rb["name"])
			}
		}
	}
	if !found {
		t.Fatalf("Host B ListRemoteBots missing bot_a: %+v", remoteBots)
	}
}

func TestRemoteHistoryReadBudget(t *testing.T) {
	ctx := t.Context()
	server := newDualHostServer(t, "history-company")
	var timelines, threads, events atomic.Int32
	var eventsUnavailable atomic.Bool
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch req.URL.Path {
		case "/v2/messages":
			if req.Method == http.MethodGet {
				if req.URL.Query().Get("root_id") == "" {
					timelines.Add(1)
				} else {
					threads.Add(1)
				}
			}
		case "/v2/events":
			events.Add(1)
			if eventsUnavailable.Load() {
				http.Error(w, "unavailable", http.StatusServiceUnavailable)
				return
			}
		}
		server.handler.ServeHTTP(w, req)
	}))
	t.Cleanup(proxy.Close)
	server.addr = proxy.Listener.Addr().String()
	host := newTestHostNode(t, server, "history-device", "Host", "owner", "owner", "Owner", "", "", "", "")
	owner := host.rt.Owner()
	conv, err := server.coreSvc.CreateConversation(ctx, contract.CreateConversationCmd{
		Actor: owner, OpID: uuid.NewString(), CompanyID: server.companyID, Kind: contract.Channel, Name: "history",
	})
	if err != nil {
		t.Fatal(err)
	}
	send := func(root string) string {
		msg, err := server.coreSvc.SendMessage(ctx, contract.SendMessageCmd{
			Actor: owner, ConversationID: conv.ID, ClientMsgID: uuid.NewString(), Body: "test", RootID: root,
		})
		if err != nil {
			t.Fatal(err)
		}
		return msg.ID
	}
	root := send("")
	for range 9 {
		send("")
	}
	check := func(wantReads int32, wantReplies int) {
		t.Helper()
		page, err := host.bridge.GetHistory(ctx, conv.ID, "", 50)
		if err != nil {
			t.Fatal(err)
		}
		if timelines.Load() != 1 || events.Load() != 1 || threads.Load() != wantReads {
			t.Fatalf("timeline=%d events=%d threads=%d, want 1/1/%d", timelines.Load(), events.Load(), threads.Load(), wantReads)
		}
		timelines.Store(0)
		events.Store(0)
		threads.Store(0)
		items := page["items"].([]map[string]any)
		if len(items) != 10 || items[0]["summary"].(map[string]any)["replyCount"] != wantReplies {
			t.Fatalf("incorrect thread-only reply count, want %d", wantReplies)
		}
	}
	check(0, 0)
	send(root)
	check(1, 1)
	eventsUnavailable.Store(true)
	check(10, 1)
}
