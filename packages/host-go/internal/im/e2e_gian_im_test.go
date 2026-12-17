package im_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// mockGianIMServer is an in-process Gian-IM v0.1 protocol server implementing real
// Ed25519 signature verification, nonce replay protection, Idempotency-Key replay,
// the REST endpoints, and /v1/ws push + inline replay + forced disconnects.
type mockGianIMServer struct {
	mu             sync.Mutex
	server         *httptest.Server
	enrollmentCode string
	enrollConsumed bool
	deviceID       string
	memberID       string
	devicePub      ed25519.PublicKey
	deviceRevoked  bool
	members        map[string]im.WireMember
	convs          map[string]im.WireConversation
	messages       map[string][]im.WireMessage
	msgByClientID  map[string]im.WireMessage
	readCursors    map[string]im.WireReadCursor
	reactions      map[string][]im.Reaction
	events         []im.WireEvent
	nonces         map[string]bool
	idempStore     map[string]mockIdempRecord
	wsConns        map[*websocket.Conn]*sync.Mutex
	inlineLimit    int
	force503       atomic.Bool
	force400Body   string
	nextSeq        uint64
	nextID         int
}

type mockIdempRecord struct {
	bodyHash string
	status   int
	respJSON []byte
}

func newMockGianIMServer(t *testing.T, enrollCode string) *mockGianIMServer {
	t.Helper()
	now := im.NowTimestamp()
	m := &mockGianIMServer{
		enrollmentCode: enrollCode,
		members:        make(map[string]im.WireMember),
		convs:          make(map[string]im.WireConversation),
		messages:       make(map[string][]im.WireMessage),
		msgByClientID:  make(map[string]im.WireMessage),
		readCursors:    make(map[string]im.WireReadCursor),
		reactions:      make(map[string][]im.Reaction),
		nonces:         make(map[string]bool),
		idempStore:     make(map[string]mockIdempRecord),
		wsConns:        make(map[*websocket.Conn]*sync.Mutex),
		inlineLimit:    500,
	}
	// Pre-seed a remote teammate human so E2E tests can interact across members.
	m.members["mem_teammate"] = im.WireMember{
		ID:          "mem_teammate",
		Kind:        im.MemberKindHuman,
		Handle:      "alice",
		DisplayName: "Alice",
		Status:      im.MemberStatusActive,
		CreatedAt:   now,
		UpdatedAt:   now,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", m.handleHealthz)
	mux.HandleFunc("POST /v1/enroll", m.handleEnroll)
	mux.HandleFunc("GET /v1/me", m.authed(m.handleMe))
	mux.HandleFunc("GET /v1/members", m.authed(m.handleMembers))
	mux.HandleFunc("POST /v1/bots", m.authed(m.handleOnboardBot))
	mux.HandleFunc("PATCH /v1/bots/{botId}", m.authed(m.handleUpdateBot))
	mux.HandleFunc("DELETE /v1/bots/{botId}", m.authed(m.handleOffboardBot))
	mux.HandleFunc("GET /v1/conversations", m.authed(m.handleListConvs))
	mux.HandleFunc("POST /v1/conversations", m.authed(m.handleCreateChannel))
	mux.HandleFunc("POST /v1/conversations/dm", m.authed(m.handleGetOrCreateDM))
	mux.HandleFunc("GET /v1/conversations/{id}", m.authed(m.handleGetConv))
	mux.HandleFunc("PATCH /v1/conversations/{id}", m.authed(m.handleUpdateConv))
	mux.HandleFunc("POST /v1/conversations/{id}/members", m.authed(m.handleAddMembers))
	mux.HandleFunc("DELETE /v1/conversations/{id}/members/{memberId}", m.authed(m.handleRemoveMember))
	mux.HandleFunc("GET /v1/conversations/{id}/messages", m.authed(m.handleListMessages))
	mux.HandleFunc("POST /v1/conversations/{id}/messages", m.authed(m.handleSendMessage))
	mux.HandleFunc("PUT /v1/conversations/{id}/messages/{messageId}/reactions", m.authed(m.handleToggleReaction))
	mux.HandleFunc("POST /v1/conversations/{id}/read", m.authed(m.handleMarkRead))
	mux.HandleFunc("GET /v1/events", m.authed(m.handleListEvents))
	mux.HandleFunc("GET /v1/ws", m.authed(m.handleWS))

	m.server = httptest.NewServer(mux)
	t.Cleanup(func() {
		m.dropAllWS()
		m.server.Close()
	})
	return m
}

func (m *mockGianIMServer) writeErr(w http.ResponseWriter, code im.ServerErrorCode, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code.HTTPStatus())
	_ = json.NewEncoder(w).Encode(im.WireErrorEnvelope{
		Error: im.WireErrorBody{Code: code, Message: msg},
	})
}

func (m *mockGianIMServer) writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (m *mockGianIMServer) authed(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if m.force503.Load() && r.URL.Path != "/v1/ws" {
			m.writeErr(w, im.CodeServiceUnavailable, "simulated outage")
			return
		}
		var body []byte
		if r.Body != nil {
			body, _ = io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		m.mu.Lock()
		pub := m.devicePub
		expectedDev := m.deviceID
		revoked := m.deviceRevoked
		m.mu.Unlock()

		if len(pub) != ed25519.PublicKeySize {
			m.writeErr(w, im.CodeAuthInvalidSignature, "unknown device")
			return
		}
		if revoked {
			m.writeErr(w, im.CodeAuthDeviceRevoked, "device revoked")
			return
		}
		devID, nonce, err := im.VerifyRequestSignature(r, pub, body, time.Now().UTC())
		if err != nil {
			if se, ok := im.AsServerError(err); ok {
				m.writeErr(w, se.Code, se.Message)
				return
			}
			m.writeErr(w, im.CodeAuthInvalidSignature, err.Error())
			return
		}
		if devID != expectedDev {
			m.writeErr(w, im.CodeAuthInvalidSignature, "device mismatch")
			return
		}
		m.mu.Lock()
		if m.nonces[nonce] {
			m.mu.Unlock()
			m.writeErr(w, im.CodeAuthNonceReplay, "nonce replay")
			return
		}
		m.nonces[nonce] = true
		m.mu.Unlock()

		next(w, r)
	}
}

func (m *mockGianIMServer) checkIdemp(w http.ResponseWriter, r *http.Request, body []byte) (key string, handled bool) {
	key = strings.TrimSpace(r.Header.Get(im.HeaderIdempotencyKey))
	if key == "" {
		return "", false
	}
	composite := r.Method + "|" + r.URL.Path + "|" + key
	hash := im.BodySHA256Hex(body)
	m.mu.Lock()
	rec, exists := m.idempStore[composite]
	m.mu.Unlock()
	if !exists {
		return composite, false
	}
	if rec.bodyHash != hash {
		m.writeErr(w, im.CodeIdempotencyConflict, "idempotency key conflict")
		return composite, true
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(im.HeaderIdempotentReplayed, "true")
	status := rec.status
	if status == http.StatusCreated {
		status = http.StatusOK
	}
	w.WriteHeader(status)
	_, _ = w.Write(rec.respJSON)
	return composite, true
}

func (m *mockGianIMServer) storeIdemp(composite string, body []byte, status int, resp any) {
	if composite == "" {
		return
	}
	raw, _ := json.Marshal(resp)
	m.mu.Lock()
	m.idempStore[composite] = mockIdempRecord{
		bodyHash: im.BodySHA256Hex(body),
		status:   status,
		respJSON: raw,
	}
	m.mu.Unlock()
}

func (m *mockGianIMServer) appendEventLocked(typ im.WireEventType, payload any) im.WireEvent {
	m.nextSeq++
	raw, _ := json.Marshal(payload)
	ev := im.WireEvent{
		Seq:        m.nextSeq,
		EventID:    fmt.Sprintf("evt_%06d", m.nextSeq),
		Type:       typ,
		OccurredAt: im.NowTimestamp(),
		Payload:    raw,
	}
	m.events = append(m.events, ev)
	return ev
}

func (m *mockGianIMServer) broadcastWS(ev im.WireEvent) {
	raw, _ := json.Marshal(ev)
	m.mu.Lock()
	conns := make([]struct {
		c  *websocket.Conn
		mu *sync.Mutex
	}, 0, len(m.wsConns))
	for c, wmu := range m.wsConns {
		conns = append(conns, struct {
			c  *websocket.Conn
			mu *sync.Mutex
		}{c, wmu})
	}
	m.mu.Unlock()
	for _, entry := range conns {
		entry.mu.Lock()
		_ = entry.c.WriteMessage(websocket.TextMessage, raw)
		entry.mu.Unlock()
	}
}

func (m *mockGianIMServer) dropAllWS() {
	m.mu.Lock()
	conns := make([]*websocket.Conn, 0, len(m.wsConns))
	for c := range m.wsConns {
		conns = append(conns, c)
	}
	m.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

func (m *mockGianIMServer) revokeAndCloseWS() {
	m.mu.Lock()
	m.deviceRevoked = true
	conns := make([]struct {
		c  *websocket.Conn
		mu *sync.Mutex
	}, 0, len(m.wsConns))
	for c, wmu := range m.wsConns {
		conns = append(conns, struct {
			c  *websocket.Conn
			mu *sync.Mutex
		}{c, wmu})
	}
	m.mu.Unlock()

	errFrame, _ := json.Marshal(im.WSErrorFrame{
		Type:    "error",
		Code:    im.CodeAuthDeviceRevoked,
		Message: "device revoked",
		Fatal:   true,
	})
	for _, entry := range conns {
		entry.mu.Lock()
		_ = entry.c.WriteMessage(websocket.TextMessage, errFrame)
		_ = entry.c.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4001, "AUTH_DEVICE_REVOKED"))
		_ = entry.c.Close()
		entry.mu.Unlock()
	}
}

// injectRemoteMessage simulates a teammate posting directly on the Gian-IM server.
func (m *mockGianIMServer) injectRemoteMessage(convID, senderID, body string, pushWS bool) im.WireMessage {
	m.mu.Lock()
	m.nextID++
	now := im.NowTimestamp()
	msg := im.WireMessage{
		ID:             fmt.Sprintf("msg_remote_%04d", m.nextID),
		ConversationID: convID,
		SenderMemberID: senderID,
		SenderDeviceID: "dev_remote_peer",
		ClientMsgID:    fmt.Sprintf("cmsg_remote_%04d", m.nextID),
		Body:           body,
		Mentions:       []string{},
		CreatedAt:      now,
	}
	m.messages[convID] = append(m.messages[convID], msg)
	if c, ok := m.convs[convID]; ok {
		c.LastMessageID = &msg.ID
		c.LastMessageAt = &now
		m.convs[convID] = c
	}
	ev := m.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: msg})
	m.mu.Unlock()
	if pushWS {
		m.broadcastWS(ev)
	}
	return msg
}

func (m *mockGianIMServer) handleHealthz(w http.ResponseWriter, r *http.Request) {
	m.writeJSON(w, http.StatusOK, im.WireHealthzResponse{Status: "ok", Version: im.ProtocolVersion, DB: "ok"})
}

func (m *mockGianIMServer) handleEnroll(w http.ResponseWriter, r *http.Request) {
	var req im.WireEnrollRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "invalid json")
		return
	}
	pub, err := im.ValidatePublicKey(req.PublicKey)
	if err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad public_key")
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if req.EnrollmentCode != m.enrollmentCode {
		m.writeErr(w, im.CodeEnrollmentCodeInvalid, "invalid code")
		return
	}
	if m.enrollConsumed {
		m.writeErr(w, im.CodeEnrollmentCodeConsumed, "code consumed")
		return
	}
	m.enrollConsumed = true
	m.deviceID = "dev_enrolled_01"
	m.memberID = "mem_self_01"
	m.devicePub = pub
	now := im.NowTimestamp()
	self := im.WireMember{
		ID:          m.memberID,
		Kind:        im.MemberKindHuman,
		Handle:      "rich",
		DisplayName: "Rich",
		Status:      im.MemberStatusActive,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	dev := im.WireTrustedDevice{
		ID:          m.deviceID,
		MemberID:    m.memberID,
		DeviceLabel: req.DeviceLabel,
		Platform:    req.Platform,
		PublicKey:   req.PublicKey,
		Status:      im.DeviceStatusActive,
		CreatedAt:   now,
	}
	m.members[self.ID] = self
	m.writeJSON(w, http.StatusCreated, im.WireEnrollResponse{
		DeviceID: dev.ID,
		MemberID: self.ID,
		Member:   self,
		Device:   dev,
	})
}

func (m *mockGianIMServer) handleMe(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	bots := []im.WireMember{}
	for _, mem := range m.members {
		if mem.Kind == im.MemberKindBot && mem.HostDeviceID != nil && *mem.HostDeviceID == m.deviceID {
			bots = append(bots, mem)
		}
	}
	m.writeJSON(w, http.StatusOK, im.WireMeResponse{
		Member: m.members[m.memberID],
		Device: im.WireTrustedDevice{
			ID:          m.deviceID,
			MemberID:    m.memberID,
			DeviceLabel: "Test Mac",
			Platform:    im.DevicePlatformMacOS,
			PublicKey:   im.EncodePublicKey(m.devicePub),
			Status:      im.DeviceStatusActive,
			CreatedAt:   im.NowTimestamp(),
		},
		HostedBots: bots,
		LatestSeq:  m.nextSeq,
	})
}

func (m *mockGianIMServer) handleMembers(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]im.WireMember, 0, len(m.members))
	for _, mem := range m.members {
		out = append(out, mem)
	}
	m.writeJSON(w, http.StatusOK, im.WireMembersResponse{Members: out})
}

func (m *mockGianIMServer) handleOnboardBot(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	idempKey, handled := m.checkIdemp(w, r, raw)
	if handled {
		return
	}
	var req im.WireOnboardBotRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad json")
		return
	}
	m.mu.Lock()
	m.nextID++
	now := im.NowTimestamp()
	devID := m.deviceID
	ownerID := m.memberID
	bot := im.WireMember{
		ID:            fmt.Sprintf("mem_bot_%04d", m.nextID),
		Kind:          im.MemberKindBot,
		Handle:        req.Handle,
		DisplayName:   req.DisplayName,
		Status:        im.MemberStatusActive,
		OwnerMemberID: &ownerID,
		HostDeviceID:  &devID,
		HostLabel:     req.HostLabel,
		Metadata:      req.Metadata,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	m.members[bot.ID] = bot
	ev := m.appendEventLocked(im.WireEventMemberUpdated, im.WireMemberUpdatedPayload{Member: bot, Reason: "onboarded"})
	m.mu.Unlock()
	m.broadcastWS(ev)
	resp := im.WireBotResponse{Bot: bot}
	m.storeIdemp(idempKey, raw, http.StatusCreated, resp)
	m.writeJSON(w, http.StatusCreated, resp)
}

func (m *mockGianIMServer) handleUpdateBot(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("botId")
	var req struct {
		DisplayName *string         `json:"display_name"`
		AvatarURL   *string         `json:"avatar_url"`
		HostLabel   *string         `json:"host_label"`
		Metadata    json.RawMessage `json:"metadata"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad json: "+err.Error())
		return
	}
	if req.DisplayName == nil && req.AvatarURL == nil && req.HostLabel == nil && len(req.Metadata) == 0 {
		m.writeErr(w, im.CodeInvalidArgument, "at least one field required")
		return
	}
	m.mu.Lock()
	bot, ok := m.members[botID]
	if !ok || bot.Kind != im.MemberKindBot {
		m.mu.Unlock()
		m.writeErr(w, im.CodeBotNotFound, "bot not found")
		return
	}
	if req.DisplayName != nil {
		bot.DisplayName = *req.DisplayName
	}
	if req.AvatarURL != nil {
		bot.AvatarURL = req.AvatarURL
	}
	if req.HostLabel != nil {
		bot.HostLabel = req.HostLabel
	}
	if len(req.Metadata) > 0 {
		merged := map[string]json.RawMessage{}
		if len(bot.Metadata) > 0 {
			_ = json.Unmarshal(bot.Metadata, &merged)
		}
		patch := map[string]json.RawMessage{}
		if err := json.Unmarshal(req.Metadata, &patch); err == nil {
			for k, v := range patch {
				merged[k] = v
			}
		}
		rawMeta, _ := json.Marshal(merged)
		bot.Metadata = rawMeta
	}
	bot.UpdatedAt = im.NowTimestamp()
	m.members[botID] = bot
	ev := m.appendEventLocked(im.WireEventMemberUpdated, im.WireMemberUpdatedPayload{Member: bot, Reason: "profile_updated"})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusOK, im.WireBotResponse{Bot: bot})
}

func (m *mockGianIMServer) handleOffboardBot(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("botId")
	m.mu.Lock()
	bot, ok := m.members[botID]
	if !ok || bot.Kind != im.MemberKindBot {
		m.mu.Unlock()
		m.writeErr(w, im.CodeBotNotFound, "bot not found")
		return
	}
	now := im.NowTimestamp()
	bot.Status = im.MemberStatusOffboarded
	bot.OffboardedAt = &now
	m.members[botID] = bot
	ev := m.appendEventLocked(im.WireEventMemberUpdated, im.WireMemberUpdatedPayload{Member: bot, Reason: "offboarded"})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusOK, im.WireBotResponse{Bot: bot})
}

func (m *mockGianIMServer) handleListConvs(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]im.WireConversationSummary, 0, len(m.convs))
	for _, c := range m.convs {
		var last *im.WireMessage
		if list := m.messages[c.ID]; len(list) > 0 {
			cp := list[len(list)-1]
			last = &cp
		}
		var rc *im.WireReadCursor
		if cur, ok := m.readCursors[c.ID+"|"+m.memberID]; ok {
			cp := cur
			rc = &cp
		}
		out = append(out, im.WireConversationSummary{Conversation: c, LastMessage: last, ReadCursor: rc})
	}
	m.writeJSON(w, http.StatusOK, im.WireConversationsResponse{Conversations: out})
}

func (m *mockGianIMServer) handleCreateChannel(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	idempKey, handled := m.checkIdemp(w, r, raw)
	if handled {
		return
	}
	var req im.WireCreateChannelRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad json")
		return
	}
	m.mu.Lock()
	m.nextID++
	now := im.NowTimestamp()
	name := req.Name
	conv := im.WireConversation{
		ID:                fmt.Sprintf("conv_srv_%04d", m.nextID),
		Kind:              im.ConversationKindChannel,
		Name:              &name,
		Topic:             req.Topic,
		CreatedByMemberID: m.memberID,
		MemberIDs:         im.DedupStrings(append([]string{m.memberID}, req.MemberIDs...)),
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	m.convs[conv.ID] = conv
	ev := m.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{Conversation: conv, ActorMemberID: m.memberID})
	m.mu.Unlock()
	m.broadcastWS(ev)
	resp := im.WireConversationResponse{Conversation: conv}
	m.storeIdemp(idempKey, raw, http.StatusCreated, resp)
	m.writeJSON(w, http.StatusCreated, resp)
}

func (m *mockGianIMServer) handleGetOrCreateDM(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	idempKey, handled := m.checkIdemp(w, r, raw)
	if handled {
		return
	}
	var req im.WireGetOrCreateDMRequest
	_ = json.Unmarshal(raw, &req)
	m.mu.Lock()
	dmKey := im.CanonicalDMKey(m.memberID, req.PeerMemberID)
	for _, c := range m.convs {
		if c.Kind == im.ConversationKindDM && len(c.MemberIDs) == 2 && im.CanonicalDMKey(c.MemberIDs[0], c.MemberIDs[1]) == dmKey {
			m.mu.Unlock()
			resp := im.WireDMResponse{Conversation: c, Created: false}
			m.storeIdemp(idempKey, raw, http.StatusOK, resp)
			m.writeJSON(w, http.StatusOK, resp)
			return
		}
	}
	m.nextID++
	now := im.NowTimestamp()
	conv := im.WireConversation{
		ID:                fmt.Sprintf("conv_dm_%04d", m.nextID),
		Kind:              im.ConversationKindDM,
		CreatedByMemberID: m.memberID,
		MemberIDs:         []string{m.memberID, req.PeerMemberID},
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	m.convs[conv.ID] = conv
	ev := m.appendEventLocked(im.WireEventConversationCreated, im.WireConversationCreatedPayload{Conversation: conv, ActorMemberID: m.memberID})
	m.mu.Unlock()
	m.broadcastWS(ev)
	resp := im.WireDMResponse{Conversation: conv, Created: true}
	m.storeIdemp(idempKey, raw, http.StatusCreated, resp)
	m.writeJSON(w, http.StatusCreated, resp)
}

func (m *mockGianIMServer) handleGetConv(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	m.mu.Lock()
	defer m.mu.Unlock()
	conv, ok := m.convs[id]
	if !ok {
		m.writeErr(w, im.CodeNotFound, "conversation not found")
		return
	}
	mems := []im.WireConversationMember{}
	for _, mid := range conv.MemberIDs {
		mems = append(mems, im.WireConversationMember{
			ConversationID:  id,
			MemberID:        mid,
			JoinedAt:        conv.CreatedAt,
			AddedByMemberID: conv.CreatedByMemberID,
		})
	}
	cursors := []im.WireReadCursor{}
	for _, rc := range m.readCursors {
		if rc.ConversationID == id {
			cursors = append(cursors, rc)
		}
	}
	m.writeJSON(w, http.StatusOK, im.WireConversationDetailResponse{
		Conversation: conv,
		Members:      mems,
		ReadCursors:  cursors,
	})
}

func (m *mockGianIMServer) handleUpdateConv(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req im.WireUpdateConversationRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	m.mu.Lock()
	conv, ok := m.convs[id]
	if !ok {
		m.mu.Unlock()
		m.writeErr(w, im.CodeNotFound, "not found")
		return
	}
	if req.Name != nil {
		conv.Name = req.Name
	}
	if req.Topic != nil {
		conv.Topic = req.Topic
	}
	conv.UpdatedAt = im.NowTimestamp()
	m.convs[id] = conv
	ev := m.appendEventLocked(im.WireEventConversationUpdated, im.WireConversationUpdatedPayload{
		Conversation:  conv,
		ActorMemberID: m.memberID,
		Change:        "metadata",
	})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusOK, im.WireConversationResponse{Conversation: conv})
}

func (m *mockGianIMServer) handleAddMembers(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	raw, _ := io.ReadAll(r.Body)
	idempKey, handled := m.checkIdemp(w, r, raw)
	if handled {
		return
	}
	var req im.WireAddMembersRequest
	_ = json.Unmarshal(raw, &req)
	m.mu.Lock()
	conv, ok := m.convs[id]
	if !ok {
		m.mu.Unlock()
		m.writeErr(w, im.CodeNotFound, "not found")
		return
	}
	conv.MemberIDs = im.DedupStrings(append(conv.MemberIDs, req.MemberIDs...))
	m.convs[id] = conv
	ev := m.appendEventLocked(im.WireEventConversationUpdated, im.WireConversationUpdatedPayload{
		Conversation:   conv,
		ActorMemberID:  m.memberID,
		Change:         "member_added",
		AddedMemberIDs: req.MemberIDs,
	})
	m.mu.Unlock()
	m.broadcastWS(ev)
	resp := im.WireAddMembersResponse{Conversation: conv, AddedMemberIDs: req.MemberIDs}
	m.storeIdemp(idempKey, raw, http.StatusOK, resp)
	m.writeJSON(w, http.StatusOK, resp)
}

func (m *mockGianIMServer) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	memberID := r.PathValue("memberId")
	m.mu.Lock()
	conv, ok := m.convs[id]
	if !ok {
		m.mu.Unlock()
		m.writeErr(w, im.CodeNotFound, "not found")
		return
	}
	next := []string{}
	for _, mid := range conv.MemberIDs {
		if mid != memberID {
			next = append(next, mid)
		}
	}
	conv.MemberIDs = next
	m.convs[id] = conv
	ev := m.appendEventLocked(im.WireEventConversationUpdated, im.WireConversationUpdatedPayload{
		Conversation:    conv,
		ActorMemberID:   m.memberID,
		Change:          "member_removed",
		RemovedMemberID: &memberID,
	})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusOK, im.WireRemoveMemberResponse{Conversation: conv, RemovedMemberID: memberID})
}

func (m *mockGianIMServer) handleListMessages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	m.mu.Lock()
	defer m.mu.Unlock()
	msgs := m.messages[id]
	if msgs == nil {
		msgs = []im.WireMessage{}
	}
	m.writeJSON(w, http.StatusOK, im.WireListMessagesResponse{Messages: msgs, HasMore: false})
}

func (m *mockGianIMServer) handleSendMessage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req im.WireSendMessageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad json")
		return
	}
	m.mu.Lock()
	if m.force400Body != "" && req.Body == m.force400Body {
		m.mu.Unlock()
		m.writeErr(w, im.CodeInvalidArgument, "rejected permanent payload")
		return
	}
	if _, ok := m.convs[id]; !ok {
		m.mu.Unlock()
		m.writeErr(w, im.CodeNotFound, "conv not found")
		return
	}
	// Idempotent client_msg_id deduplication.
	dedupKey := id + "|" + req.ClientMsgID
	if existing, ok := m.msgByClientID[dedupKey]; ok {
		m.mu.Unlock()
		m.writeJSON(w, http.StatusOK, im.WireSendMessageResponse{Message: existing})
		return
	}
	m.nextID++
	now := im.NowTimestamp()
	sender := m.memberID
	if req.AsBotID != nil && *req.AsBotID != "" {
		sender = *req.AsBotID
	}
	msg := im.WireMessage{
		ID:             fmt.Sprintf("msg_srv_%04d", m.nextID),
		ConversationID: id,
		SenderMemberID: sender,
		SenderDeviceID: m.deviceID,
		ClientMsgID:    req.ClientMsgID,
		RootID:         req.RootID,
		Body:           req.Body,
		Mentions:       im.DedupStrings(req.Mentions),
		CreatedAt:      now,
	}
	m.messages[id] = append(m.messages[id], msg)
	m.msgByClientID[dedupKey] = msg
	ev := m.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: msg})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusCreated, im.WireSendMessageResponse{Message: msg})
}

func (m *mockGianIMServer) handleToggleReaction(w http.ResponseWriter, r *http.Request) {
	var req im.WireToggleReactionRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		m.writeErr(w, im.CodeInvalidArgument, "bad json")
		return
	}
	key := r.PathValue("id") + "|" + r.PathValue("messageId")
	m.mu.Lock()
	list := m.reactions[key]
	next := []im.Reaction{}
	for _, reaction := range list {
		if reaction.Emoji != req.Emoji {
			next = append(next, reaction)
			continue
		}
		members := []string{}
		for _, memberID := range reaction.MemberIDs {
			if memberID != m.memberID {
				members = append(members, memberID)
			}
		}
		if len(members) > 0 {
			next = append(next, im.Reaction{Emoji: reaction.Emoji, MemberIDs: members})
		}
	}
	if req.On {
		next = append(next, im.Reaction{Emoji: req.Emoji, MemberIDs: []string{m.memberID}})
	}
	m.reactions[key] = next
	m.mu.Unlock()
	m.writeJSON(w, http.StatusOK, im.WireToggleReactionResponse{Reactions: next})
}

func (m *mockGianIMServer) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req im.WireMarkReadRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	m.mu.Lock()
	now := im.NowTimestamp()
	mid := req.LastReadMessageID
	rc := im.WireReadCursor{
		ConversationID:    id,
		MemberID:          m.memberID,
		LastReadMessageID: &mid,
		LastReadAt:        now,
		UpdatedAt:         now,
	}
	m.readCursors[id+"|"+m.memberID] = rc
	ev := m.appendEventLocked(im.WireEventReadUpdated, im.WireReadUpdatedPayload{ReadCursor: rc})
	m.mu.Unlock()
	m.broadcastWS(ev)
	m.writeJSON(w, http.StatusOK, im.WireMarkReadResponse{ReadCursor: rc})
}

func (m *mockGianIMServer) handleListEvents(w http.ResponseWriter, r *http.Request) {
	afterSeq, _ := strconv.ParseUint(r.URL.Query().Get("after_seq"), 10, 64)
	limit := 200
	if rawLim := r.URL.Query().Get("limit"); rawLim != "" {
		if n, err := strconv.Atoi(rawLim); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []im.WireEvent{}
	for _, ev := range m.events {
		if ev.Seq > afterSeq {
			out = append(out, ev)
		}
	}
	hasMore := false
	if len(out) > limit {
		out = out[:limit]
		hasMore = true
	}
	nextSeq := afterSeq
	if len(out) > 0 {
		nextSeq = out[len(out)-1].Seq
	} else if m.nextSeq > nextSeq {
		nextSeq = m.nextSeq
	}
	m.writeJSON(w, http.StatusOK, im.WireListEventsResponse{
		Events:    out,
		NextSeq:   nextSeq,
		LatestSeq: m.nextSeq,
		HasMore:   hasMore,
	})
}

func (m *mockGianIMServer) handleWS(w http.ResponseWriter, r *http.Request) {
	afterSeq, _ := strconv.ParseUint(r.URL.Query().Get("after_seq"), 10, 64)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	wmu := &sync.Mutex{}
	m.mu.Lock()
	m.wsConns[conn] = wmu
	latest := m.nextSeq
	devID := m.deviceID
	memID := m.memberID
	limit := m.inlineLimit
	var replay []im.WireEvent
	for _, ev := range m.events {
		if ev.Seq > afterSeq {
			replay = append(replay, ev)
		}
	}
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.wsConns, conn)
		m.mu.Unlock()
		_ = conn.Close()
	}()

	writeFrame := func(v any) error {
		raw, _ := json.Marshal(v)
		wmu.Lock()
		defer wmu.Unlock()
		return conn.WriteMessage(websocket.TextMessage, raw)
	}

	if err := writeFrame(im.WSHelloFrame{
		Type:                "hello",
		DeviceID:            devID,
		MemberID:            memID,
		LatestSeq:           latest,
		HeartbeatIntervalMs: 500,
		ServerTime:          im.NowTimestamp(),
	}); err != nil {
		return
	}

	hasMore := false
	if len(replay) > limit {
		replay = replay[:limit]
		hasMore = true
	}
	throughSeq := latest
	for _, ev := range replay {
		if err := writeFrame(ev); err != nil {
			return
		}
	}
	if hasMore && len(replay) > 0 {
		throughSeq = replay[len(replay)-1].Seq
	}
	if err := writeFrame(im.WSReplayCompleteFrame{
		Type:       "replay.complete",
		ThroughSeq: throughSeq,
		HasMore:    hasMore,
	}); err != nil {
		return
	}

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var pf im.WSPingPongFrame
		if json.Unmarshal(data, &pf) == nil && pf.Type == "ping" {
			_ = writeFrame(im.WSPingPongFrame{Type: "pong", TS: pf.TS})
		}
	}
}

func TestE2EAll18CompanyIMEndpoints(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-TEST-18")

	cli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: srv.server.URL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}

	// 1. GET /healthz
	hz, err := cli.Healthz(ctx)
	if err != nil || hz.Status != "ok" {
		t.Fatalf("Healthz: %v %+v", err, hz)
	}

	// 2. POST /v1/enroll
	pair, _ := im.GenerateIdentityKeyPair()
	enr, err := cli.Enroll(ctx, im.WireEnrollRequest{
		EnrollmentCode: "ENR-TEST-18",
		PublicKey:      pair.PublicKeyBase64URL(),
		DeviceLabel:    "MacBook Pro",
		Platform:       im.DevicePlatformMacOS,
	})
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	cli.SetCredentials(enr.DeviceID, enr.MemberID, pair.PrivateKey)

	// 3. GET /v1/me
	me, err := cli.GetMe(ctx)
	if err != nil || me.Device.ID != enr.DeviceID {
		t.Fatalf("GetMe: %v %+v", err, me)
	}

	// 4. GET /v1/members
	mems, err := cli.ListMembers(ctx, im.ListMembersFilter{})
	if err != nil || len(mems) < 2 {
		t.Fatalf("ListMembers: %v %+v", err, mems)
	}

	// 5. POST /v1/bots + Idempotency-Key replay verification
	bot, replayed, err := cli.OnboardBot(ctx, im.WireOnboardBotRequest{
		Handle:      "ci-bot",
		DisplayName: "CI Bot",
	}, "idemp-bot-1")
	if err != nil || replayed {
		t.Fatalf("OnboardBot 1: replayed=%v err=%v", replayed, err)
	}
	bot2, replayed2, err := cli.OnboardBot(ctx, im.WireOnboardBotRequest{
		Handle:      "ci-bot",
		DisplayName: "CI Bot",
	}, "idemp-bot-1")
	if err != nil || !replayed2 || bot2.ID != bot.ID {
		t.Fatalf("OnboardBot replay failed: id1=%s id2=%s replayed=%v err=%v", bot.ID, bot2.ID, replayed2, err)
	}

	// 8. POST /v1/conversations
	topic := "ops"
	ch, _, err := cli.CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "ops",
		Topic:     &topic,
		MemberIDs: []string{"mem_teammate"},
	}, "idemp-ch-1")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// 9. POST /v1/conversations/dm
	dmRes, _, err := cli.GetOrCreateDM(ctx, im.WireGetOrCreateDMRequest{PeerMemberID: "mem_teammate"}, "idemp-dm-1")
	if err != nil || !dmRes.Created {
		t.Fatalf("GetOrCreateDM: %v %+v", err, dmRes)
	}

	// 7. GET /v1/conversations
	convs, err := cli.ListConversations(ctx)
	if err != nil || len(convs) < 2 {
		t.Fatalf("ListConversations: %v len=%d", err, len(convs))
	}

	// 10. GET /v1/conversations/{id}
	detail, err := cli.GetConversation(ctx, ch.ID)
	if err != nil || detail.Conversation.ID != ch.ID {
		t.Fatalf("GetConversation: %v", err)
	}

	// 11. PATCH /v1/conversations/{id}
	newTopic := "ops updated"
	upd, err := cli.UpdateConversation(ctx, ch.ID, im.WireUpdateConversationRequest{Topic: &newTopic})
	if err != nil || upd.Topic == nil || *upd.Topic != newTopic {
		t.Fatalf("UpdateConversation: %v %+v", err, upd)
	}

	// 12. POST /v1/conversations/{id}/members
	added, _, err := cli.AddConversationMembers(ctx, ch.ID, im.WireAddMembersRequest{MemberIDs: []string{bot.ID}}, "idemp-add-1")
	if err != nil || len(added.AddedMemberIDs) != 1 {
		t.Fatalf("AddConversationMembers: %v", err)
	}

	// 13. DELETE /v1/conversations/{id}/members/{memberId}
	rm, err := cli.RemoveConversationMember(ctx, ch.ID, bot.ID, nil)
	if err != nil || rm.RemovedMemberID != bot.ID {
		t.Fatalf("RemoveConversationMember: %v", err)
	}

	// 15. POST /v1/conversations/{id}/messages + client_msg_id dedupe + ack verification
	msg1, created1, err := cli.SendMessage(ctx, ch.ID, im.WireSendMessageRequest{
		ClientMsgID: "cmsg-e2e-1",
		Body:        "hello wire",
	})
	if err != nil || !created1 {
		t.Fatalf("SendMessage 1: created=%v err=%v", created1, err)
	}
	msg1Dup, created2, err := cli.SendMessage(ctx, ch.ID, im.WireSendMessageRequest{
		ClientMsgID: "cmsg-e2e-1",
		Body:        "hello wire",
	})
	if err != nil || created2 || msg1Dup.ID != msg1.ID {
		t.Fatalf("SendMessage dedupe failed: id1=%s id2=%s created2=%v err=%v", msg1.ID, msg1Dup.ID, created2, err)
	}

	// 14. GET /v1/conversations/{id}/messages
	msgPage, err := cli.ListMessages(ctx, ch.ID, im.WireListMessagesOptions{Limit: 50})
	if err != nil || len(msgPage.Messages) != 1 {
		t.Fatalf("ListMessages: %v len=%d", err, len(msgPage.Messages))
	}

	// 16. POST /v1/conversations/{id}/read
	rc, err := cli.MarkRead(ctx, ch.ID, im.WireMarkReadRequest{LastReadMessageID: msg1.ID})
	if err != nil || rc.LastReadMessageID == nil || *rc.LastReadMessageID != msg1.ID {
		t.Fatalf("MarkRead: %v %+v", err, rc)
	}

	// 6. DELETE /v1/bots/{botId}
	offBot, err := cli.OffboardBot(ctx, bot.ID)
	if err != nil || offBot.Status != im.MemberStatusOffboarded {
		t.Fatalf("OffboardBot: %v %+v", err, offBot)
	}

	// 17. GET /v1/events
	evPage, err := cli.ListEvents(ctx, 0, 100)
	if err != nil || len(evPage.Events) < 6 {
		t.Fatalf("ListEvents: %v len=%d", err, len(evPage.Events))
	}
}

func TestE2EWSReconnectBackfillAndOfflineOutboxDedupe(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-E2E-LIVE")
	// Force small inline WS replay cap so reconnect exercises replay.complete(has_more=true) -> HTTP GET /v1/events backfill!
	srv.inlineLimit = 2
	srv.force400Body = "REJECT_PERMANENT_400"

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        ks,
		WSBaseBackoff:   40 * time.Millisecond,
		WSMaxBackoff:    120 * time.Millisecond,
		WSPingInterval:  150 * time.Millisecond,
		OutboxBaseDelay: 40 * time.Millisecond,
		OutboxMaxDelay:  120 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()

	// 1. Enroll via Service.Enroll.
	st, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-E2E-LIVE",
		DeviceLabel:    "E2E Mac",
	})
	if err != nil || st.State != im.AccountStateEnrolled {
		t.Fatalf("Enroll failed: err=%v status=%+v", err, st)
	}

	// Wait for WS connection to reach connected.
	waitUntil(t, 3*time.Second, func() bool {
		cur, _ := svc.Status(ctx)
		return cur.ConnectionState == im.ConnConnected
	})

	// Create a shared channel on the server and pull it.
	topic := "e2e"
	remoteConv, _, err := svc.Client().CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "e2e-room",
		Topic:     &topic,
		MemberIDs: []string{"mem_teammate"},
	}, "e2e-chan-1")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		c, _ := store.GetConversation(ctx, remoteConv.ID)
		return c != nil
	})

	// 2. Live /v1/ws push from remote teammate.
	liveMsg := srv.injectRemoteMessage(remoteConv.ID, "mem_teammate", "live ws hello", true)
	waitUntil(t, 3*time.Second, func() bool {
		m, _ := store.GetMessage(ctx, liveMsg.ID)
		return m != nil && m.Body == "live ws hello"
	})

	// 3. Forced WS disconnect + 5 missed remote messages while offline -> reconnect + inline replay(2) + HTTP backfill(3)!
	srv.dropAllWS()
	var missedIDs []string
	for i := 1; i <= 5; i++ {
		m := srv.injectRemoteMessage(remoteConv.ID, "mem_teammate", fmt.Sprintf("missed-%d", i), false)
		missedIDs = append(missedIDs, m.ID)
	}
	waitUntil(t, 4*time.Second, func() bool {
		for _, id := range missedIDs {
			if m, _ := store.GetMessage(ctx, id); m == nil {
				return false
			}
		}
		return true
	})

	// 4. Offline Outbox queuing during 503 outage -> reconnect flush with client_msg_id dedupe (ZERO duplicates!)
	srv.force503.Store(true)
	res1, err := svc.SendMessage(ctx, remoteConv.ID, im.SendInput{
		Body:        "queued while offline",
		ClientMsgID: "cmsg-offline-1",
	})
	if err != nil || res1.Delivery != im.DeliveryPending {
		t.Fatalf("expected optimistic pending delivery, got res=%+v err=%v", res1, err)
	}
	// Also queue a message that will get a permanent 400 once server recovers, plus a valid one after it.
	resBad, err := svc.SendMessage(ctx, remoteConv.ID, im.SendInput{
		Body:        "REJECT_PERMANENT_400",
		ClientMsgID: "cmsg-perm-400",
	})
	if err != nil {
		t.Fatalf("SendMessage bad: %v", err)
	}
	res2, err := svc.SendMessage(ctx, remoteConv.ID, im.SendInput{
		Body:        "queued after perm error",
		ClientMsgID: "cmsg-offline-2",
	})
	if err != nil {
		t.Fatalf("SendMessage 2: %v", err)
	}

	// Trigger flush while server returns 503: items MUST remain pending (FIFO preserved).
	flush503, _ := svc.FlushOutbox(ctx)
	if flush503.Flushed != 0 || flush503.Remaining != 3 {
		t.Fatalf("expected 0 flushed & 3 remaining during 503, got %+v", flush503)
	}

	// Recover server -> flush outbox!
	srv.force503.Store(false)
	flushOK, err := svc.FlushOutbox(ctx)
	if err != nil {
		t.Fatalf("FlushOutbox after recovery: %v", err)
	}
	// Background retry timer (40ms) may flush before synchronous FlushOutbox acquires flushSem;
	// assert 0 remaining and 1 permanent failed here, then verify both valid messages reconciled below.
	if flushOK.Failed != 1 || flushOK.Remaining != 0 {
		t.Fatalf("expected 1 permanent failed and 0 remaining; got %+v", flushOK)
	}

	// Verify optimistic messages reconciled to synced, permanent 400 marked failed, and ZERO duplicate rows!
	m1, _ := store.GetMessage(ctx, res1.Message.ID)
	mBad, _ := store.GetMessage(ctx, resBad.Message.ID)
	m2, _ := store.GetMessage(ctx, res2.Message.ID)
	if m1.SyncState != im.SyncStateSynced || m1.RemoteID == "" {
		t.Fatalf("expected m1 synced with remote_id, got %+v", m1)
	}
	if mBad.SyncState != im.SyncStateFailed {
		t.Fatalf("expected mBad failed, got %+v", mBad)
	}
	if m2.SyncState != im.SyncStateSynced || m2.RemoteID == "" {
		t.Fatalf("expected m2 synced with remote_id, got %+v", m2)
	}

	// Trigger SyncEvents (even if server replays message.created for our own messages) -> verify exact message count with ZERO duplicates!
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents: %v", err)
	}
	page, err := svc.ListMessages(ctx, remoteConv.ID, im.Page{Limit: 50})
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	// Expected total: 1 live + 5 missed + 3 local (2 synced + 1 failed) = 9 unique messages.
	if len(page.Messages) != 9 {
		t.Fatalf("expected exactly 9 deduplicated messages, got %d", len(page.Messages))
	}

	// 5. Publish local bot & verify S5 bot lifecycle + unenroll offboarding + auth_failed on revoke!
	_, err = svc.RegisterLocalBot(ctx, "helper-bot", "helperbot", "Helper Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	pubRes, err := svc.PublishBots(ctx, []string{"helper-bot"}, true)
	if err != nil || len(pubRes.Bots) != 1 || pubRes.Bots[0].SyncState != im.BotSyncActive {
		t.Fatalf("PublishBots failed: %v %+v", err, pubRes)
	}

	// Simulate server revoking this device -> WS close 4001 transitions connectionState to auth_failed!
	srv.revokeAndCloseWS()
	waitUntil(t, 3*time.Second, func() bool {
		cur, _ := svc.Status(ctx)
		return cur.State == im.AccountStateEnrolled && cur.ConnectionState == im.ConnAuthFailed
	})

	// Unenroll after revocation cleans up safely and returns to unenrolled.
	rem, err := svc.Unenroll(ctx, true)
	if err != nil || rem.State != "unenrolled" {
		t.Fatalf("Unenroll failed: %v %+v", err, rem)
	}
	finalSt, _ := svc.Status(ctx)
	if finalSt.State != im.AccountStateUnenrolled {
		t.Fatalf("expected unenrolled after Unenroll, got %+v", finalSt)
	}
}

func TestE2ERedirectBlockedClockSkewAndReconcileGuard(t *testing.T) {
	ctx := context.Background()

	// 1. Verify CompanyClient strictly refuses HTTP redirects (PR #14 security invariant).
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1/elsewhere", http.StatusFound)
	}))
	defer redirSrv.Close()
	redirCli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: redirSrv.URL})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	if _, err := redirCli.Healthz(ctx); err == nil {
		t.Fatalf("expected redirect to be rejected")
	}

	// 2. Verify clock skew auto-adjustment when server returns AUTH_TIMESTAMP_SKEW + Date header.
	var skewAttempts atomic.Int32
	skewSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if skewAttempts.Add(1) == 1 {
			w.Header().Set("Date", time.Now().UTC().Format(http.TimeFormat))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(im.WireErrorEnvelope{
				Error: im.WireErrorBody{Code: im.CodeAuthTimestampSkew, Message: "clock skewed"},
			})
			return
		}
		// Second attempt should carry a timestamp close to real UTC now!
		ts, _ := strconv.ParseInt(r.Header.Get(im.HeaderTimestamp), 10, 64)
		diff := time.Now().UTC().Unix() - ts
		if diff < -5 || diff > 5 {
			t.Errorf("expected clock offset calibrated near now, diff=%ds", diff)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(im.WireMembersResponse{Members: []im.WireMember{}})
	}))
	defer skewSrv.Close()

	// Start client with a clock skewed 10 minutes behind server.
	skewCli, err := im.NewCompanyClient(im.CompanyClientOptions{
		BaseURL: skewSrv.URL,
		Now:     func() time.Time { return time.Now().UTC().Add(-10 * time.Minute) },
	})
	if err != nil {
		t.Fatalf("NewCompanyClient skew: %v", err)
	}
	pair, _ := im.GenerateIdentityKeyPair()
	skewCli.SetCredentials("dev_skew", "mem_skew", pair.PrivateKey)
	_, firstErr := skewCli.ListMembers(ctx, im.ListMembersFilter{})
	se, ok := im.AsServerError(firstErr)
	if !ok || se.Code != im.CodeAuthTimestampSkew {
		t.Fatalf("expected AUTH_TIMESTAMP_SKEW on first call, got %v", firstErr)
	}
	if _, secondErr := skewCli.ListMembers(ctx, im.ListMembersFilter{}); secondErr != nil {
		t.Fatalf("expected second call to succeed after clock calibration, got %v", secondErr)
	}

	// 3. Verify Unenroll refuses with IM_RECONCILIATION_REQUIRED when a bot cannot be offboarded,
	// and succeeds once ReconcileBots resolves it, plus interrupted clearing-marker recovery on restart.
	srv := newMockGianIMServer(t, "ENR-REC-1")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-REC-1",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "ops-bot", "opsbot", "Ops Bot"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"ops-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	// Simulate outage during unenroll -> bot transitions to pending_offboard and returns IM_RECONCILIATION_REQUIRED.
	srv.force503.Store(true)
	_, unErr := svc.Unenroll(ctx, true)
	he := im.MapServerErrorToHostError(unErr)
	if he == nil || he.Code != im.HostErrReconciliationRequired {
		t.Fatalf("expected IM_RECONCILIATION_REQUIRED, got %v", unErr)
	}

	// Recover server -> ReconcileBots offboards cleanly -> Unenroll succeeds!
	srv.force503.Store(false)
	recRes, err := svc.ReconcileBots(ctx, []string{"ops-bot"})
	if err != nil || len(recRes.Bots) != 1 || recRes.Bots[0].SyncState != im.BotSyncUnpublished {
		t.Fatalf("ReconcileBots failed: %v %+v", err, recRes)
	}
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll after reconcile: %v", err)
	}

	// 4. Verify interrupted clearing marker finishes cleanup cleanly on restart (PR #16).
	if err := store.SaveAccount(ctx, im.AccountRecord{
		ServerURL:      srv.server.URL,
		DeviceID:       "dev_interrupted",
		MemberID:       "mem_interrupted",
		State:          im.AccountStateEnrolled,
		ClearingMarker: "clr_crash_mid_unenroll",
	}); err != nil {
		t.Fatalf("SaveAccount interrupted: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})
	if err != nil {
		t.Fatalf("NewService recovery: %v", err)
	}
	defer svc2.Close()
	recSt, _ := svc2.Status(ctx)
	if recSt.State != im.AccountStateUnenrolled {
		t.Fatalf("expected clearing marker recovery to finish unenroll, got %+v", recSt)
	}
}

func TestSyncEventsUncachedMessageCreatedHydratesConversationMembers(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P2-PRE-01")

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: ks,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	st, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P2-PRE-01",
		DeviceLabel:    "Mac PreFlight",
	})
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Inject a remote colleague and a brand-new remote conversation directly on the server
	// (bypassing any prior conversation.created event) so SyncEvents receives an uncached
	// message.created and must hydrate via GET /v1/conversations/{id} returning []ConversationMember.
	now := im.NowTimestamp()
	srv.mu.Lock()
	selfMemberID := srv.memberID
	colleagueID := "mem_colleague_preflight"
	srv.members[colleagueID] = im.WireMember{
		ID:          colleagueID,
		Handle:      "alice",
		DisplayName: "Alice PreFlight",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	convID := "conv_uncached_preflight"
	convName := "preflight-room"
	srv.convs[convID] = im.WireConversation{
		ID:                convID,
		Kind:              im.ConversationKindChannel,
		Name:              &convName,
		CreatedByMemberID: colleagueID,
		MemberIDs:         []string{colleagueID, selfMemberID},
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	msg := im.WireMessage{
		ID:             "msg_uncached_1",
		ConversationID: convID,
		SenderMemberID: colleagueID,
		SenderDeviceID: "dev_alice",
		ClientMsgID:    "cm_uncached_1",
		Body:           "Hello from uncached channel",
		Mentions:       []string{},
		CreatedAt:      now,
	}
	srv.messages[convID] = append(srv.messages[convID], msg)
	srv.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: msg})
	srv.mu.Unlock()
	_ = st

	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents on uncached message.created failed: %v", err)
	}

	// Verify conversation, membership, member directory hydration, and message persistence (no blank member IDs).
	conv, err := store.GetConversation(ctx, convID)
	if err != nil || conv == nil {
		t.Fatalf("expected hydrated conversation %q, got conv=%v err=%v", convID, conv, err)
	}
	if len(conv.MemberIDs) != 2 {
		t.Fatalf("expected 2 hydrated conversation members, got %v", conv.MemberIDs)
	}
	var blankMembers int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_members WHERE TRIM(id) = ''`).Scan(&blankMembers); err != nil {
		t.Fatalf("query blank im_members: %v", err)
	}
	if blankMembers != 0 {
		t.Fatalf("expected 0 blank im_members rows, got %d", blankMembers)
	}
	alice, err := store.GetMember(ctx, colleagueID)
	if err != nil || alice == nil || alice.Handle != "alice" || alice.DisplayName != "Alice PreFlight" {
		t.Fatalf("expected hydrated colleague member alice, got %+v err=%v", alice, err)
	}
	msgs, err := svc.ListMessages(ctx, convID, im.Page{Limit: 20})
	if err != nil || len(msgs.Messages) != 1 || msgs.Messages[0].Body != "Hello from uncached channel" {
		t.Fatalf("expected hydrated message, got %+v err=%v", msgs, err)
	}
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("condition not satisfied within %v", timeout)
}
