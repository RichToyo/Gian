package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

type recordedCompanyRequest struct {
	Method string
	Path   string
	Body   map[string]any
}

type mockCompanyIMServerForPicker struct {
	mu           sync.Mutex
	server       *httptest.Server
	selfDeviceID string
	selfMemberID string
	members      map[string]im.WireMember
	convs        map[string]im.WireConversation
	events       []im.WireEvent
	requests     []recordedCompanyRequest
	wsConns      map[*websocket.Conn]*sync.Mutex
	nextSeq      uint64
	nextID       int
}

func newMockCompanyIMServerForPicker(t *testing.T) *mockCompanyIMServerForPicker {
	t.Helper()
	now := im.NowTimestamp()
	devB := "dev_mac_studio_b"
	labelB := "Mac Studio B"
	devC := "dev_linux_c"
	labelC := "Linux Server C"
	devSelf := "dev_self_a"
	labelSelf := "MacBook A"

	m := &mockCompanyIMServerForPicker{
		selfDeviceID: devSelf,
		selfMemberID: "mem_owner_a",
		members:      make(map[string]im.WireMember),
		convs:        make(map[string]im.WireConversation),
		wsConns:      make(map[*websocket.Conn]*sync.Mutex),
	}
	m.members["mem_owner_a"] = im.WireMember{
		ID:          "mem_owner_a",
		Kind:        im.MemberKindHuman,
		Handle:      "owner_a",
		DisplayName: "Owner A",
		Status:      im.MemberStatusActive,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	m.members["mem_human_alice"] = im.WireMember{
		ID:          "mem_human_alice",
		Kind:        im.MemberKindHuman,
		Handle:      "alice",
		DisplayName: "Alice Human",
		Status:      im.MemberStatusActive,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	// Bot hosted on Device A (same device as enrolled host) -> must be excluded from remote bots.
	m.members["mem_local_hosted_bot"] = im.WireMember{
		ID:           "mem_local_hosted_bot",
		Kind:         im.MemberKindBot,
		Handle:       "local_a_bot",
		DisplayName:  "Local Hosted Bot",
		Status:       im.MemberStatusActive,
		HostDeviceID: &devSelf,
		HostLabel:    &labelSelf,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	// Active remote bot on Device B with private DM policy -> must still appear in channel picker!
	m.members["mem_remote_bot_b"] = im.WireMember{
		ID:           "mem_remote_bot_b",
		Kind:         im.MemberKindBot,
		Handle:       "scout_b",
		DisplayName:  "Scout B",
		Status:       im.MemberStatusActive,
		HostDeviceID: &devB,
		HostLabel:    &labelB,
		Metadata:     json.RawMessage(`{"dm_visibility":"private","host_machine_id":"dev_mac_studio_b"}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	// Active remote bot on Device C.
	m.members["mem_remote_bot_c"] = im.WireMember{
		ID:           "mem_remote_bot_c",
		Kind:         im.MemberKindBot,
		Handle:       "coder_c",
		DisplayName:  "Coder C",
		Status:       im.MemberStatusActive,
		HostDeviceID: &devC,
		HostLabel:    &labelC,
		Metadata:     json.RawMessage(`{"dm_visibility":"public","host_machine_id":"dev_linux_c"}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	// Offboarded remote bot on Device B -> must be excluded from remote bots.
	m.members["mem_remote_bot_offboarded"] = im.WireMember{
		ID:           "mem_remote_bot_offboarded",
		Kind:         im.MemberKindBot,
		Handle:       "retired_b",
		DisplayName:  "Retired B",
		Status:       im.MemberStatusOffboarded,
		HostDeviceID: &devB,
		HostLabel:    &labelB,
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/enroll", func(w http.ResponseWriter, r *http.Request) {
		var req im.WireEnrollRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		now := im.NowTimestamp()
		m.mu.Lock()
		self := m.members[m.selfMemberID]
		devID := m.selfDeviceID
		m.mu.Unlock()
		dev := im.WireTrustedDevice{
			ID:          devID,
			MemberID:    self.ID,
			DeviceLabel: labelSelf,
			Platform:    im.DevicePlatformMacOS,
			PublicKey:   req.PublicKey,
			Status:      im.DeviceStatusActive,
			CreatedAt:   now,
		}
		writePickerMockJSON(w, http.StatusCreated, im.WireEnrollResponse{
			DeviceID: dev.ID,
			MemberID: self.ID,
			Member:   self,
			Device:   dev,
		})
	})
	mux.HandleFunc("GET /v1/me", func(w http.ResponseWriter, r *http.Request) {
		now := im.NowTimestamp()
		m.mu.Lock()
		self := m.members[m.selfMemberID]
		devID := m.selfDeviceID
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"device": im.WireTrustedDevice{
				ID:          devID,
				MemberID:    self.ID,
				DeviceLabel: labelSelf,
				Platform:    im.DevicePlatformMacOS,
				Status:      im.DeviceStatusActive,
				CreatedAt:   now,
			},
			"member": self,
		})
	})
	mux.HandleFunc("GET /v1/members", func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		list := make([]im.WireMember, 0, len(m.members))
		for _, mem := range m.members {
			list = append(list, mem)
		}
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"members": list,
		})
	})
	mux.HandleFunc("POST /v1/bots", func(w http.ResponseWriter, r *http.Request) {
		var req im.WireOnboardBotRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		m.mu.Lock()
		m.nextID++
		botID := fmt.Sprintf("mem_srv_bot_%d", m.nextID)
		devID := m.selfDeviceID
		label := labelSelf
		now := im.NowTimestamp()
		wm := im.WireMember{
			ID:           botID,
			Kind:         im.MemberKindBot,
			Handle:       req.Handle,
			DisplayName:  req.DisplayName,
			Status:       im.MemberStatusActive,
			HostDeviceID: &devID,
			HostLabel:    &label,
			Metadata:     req.Metadata,
			CreatedAt:    now,
			UpdatedAt:    now,
		}
		m.members[botID] = wm
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusCreated, map[string]any{
			"bot": wm,
		})
	})
	mux.HandleFunc("GET /v1/conversations", func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		list := make([]im.WireConversationSummary, 0, len(m.convs))
		for _, c := range m.convs {
			list = append(list, im.WireConversationSummary{Conversation: c})
		}
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"conversations": list,
		})
	})
	mux.HandleFunc("POST /v1/conversations", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		m.record(r.Method, r.URL.Path, body)

		var req struct {
			Name      string   `json:"name"`
			Topic     *string  `json:"topic"`
			MemberIDs []string `json:"member_ids"`
		}
		_ = json.Unmarshal(raw, &req)
		m.mu.Lock()
		for _, mid := range req.MemberIDs {
			mem, exists := m.members[mid]
			if !exists || mem.Status != im.MemberStatusActive {
				m.mu.Unlock()
				writePickerMockJSON(w, http.StatusNotFound, im.WireErrorEnvelope{
					Error: im.WireErrorBody{
						Code:    im.CodeNotFound,
						Message: fmt.Sprintf("unknown or inactive member_id %q", mid),
					},
				})
				return
			}
		}
		m.nextID++
		id := fmt.Sprintf("conv_srv_%d", m.nextID)
		now := im.NowTimestamp()
		name := req.Name
		conv := im.WireConversation{
			ID:                id,
			Kind:              im.ConversationKindChannel,
			Name:              &name,
			Topic:             req.Topic,
			CreatedByMemberID: m.selfMemberID,
			MemberIDs:         req.MemberIDs,
			CreatedAt:         now,
			UpdatedAt:         now,
		}
		m.convs[id] = conv
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusCreated, map[string]any{
			"conversation": conv,
		})
	})
	mux.HandleFunc("POST /v1/conversations/{id}/members", func(w http.ResponseWriter, r *http.Request) {
		convID := r.PathValue("id")
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		m.record(r.Method, r.URL.Path, body)

		var req struct {
			MemberIDs []string `json:"member_ids"`
		}
		_ = json.Unmarshal(raw, &req)
		m.mu.Lock()
		for _, mid := range req.MemberIDs {
			mem, exists := m.members[mid]
			if !exists || mem.Status != im.MemberStatusActive {
				m.mu.Unlock()
				writePickerMockJSON(w, http.StatusNotFound, im.WireErrorEnvelope{
					Error: im.WireErrorBody{
						Code:    im.CodeNotFound,
						Message: fmt.Sprintf("unknown or inactive member_id %q", mid),
					},
				})
				return
			}
		}
		conv := m.convs[convID]
		conv.MemberIDs = im.DedupStrings(append(conv.MemberIDs, req.MemberIDs...))
		conv.UpdatedAt = im.NowTimestamp()
		m.convs[convID] = conv
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"conversation": conv,
			"added":        req.MemberIDs,
		})
	})
	mux.HandleFunc("DELETE /v1/conversations/{id}/members/{memberId}", func(w http.ResponseWriter, r *http.Request) {
		convID := r.PathValue("id")
		memberID := r.PathValue("memberId")
		m.record(r.Method, r.URL.Path, nil)

		m.mu.Lock()
		conv := m.convs[convID]
		kept := make([]string, 0, len(conv.MemberIDs))
		for _, mid := range conv.MemberIDs {
			if mid != memberID {
				kept = append(kept, mid)
			}
		}
		conv.MemberIDs = kept
		conv.UpdatedAt = im.NowTimestamp()
		m.convs[convID] = conv
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"conversation": conv,
		})
	})
	mux.HandleFunc("POST /v1/conversations/{id}/messages", func(w http.ResponseWriter, r *http.Request) {
		convID := r.PathValue("id")
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		m.record(r.Method, r.URL.Path, body)

		var req im.WireSendMessageRequest
		_ = json.Unmarshal(raw, &req)
		m.mu.Lock()
		m.nextID++
		m.nextSeq++
		msgID := fmt.Sprintf("msg_srv_%d", m.nextID)
		seq := m.nextSeq
		now := im.NowTimestamp()
		msg := im.WireMessage{
			ID:             msgID,
			ConversationID: convID,
			SenderMemberID: m.selfMemberID,
			SenderDeviceID: m.selfDeviceID,
			ClientMsgID:    req.ClientMsgID,
			RootID:         req.RootID,
			Body:           req.Body,
			Mentions:       req.Mentions,
			CreatedAt:      now,
			Seq:            seq,
		}
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusCreated, map[string]any{
			"message": msg,
		})
	})
	mux.HandleFunc("GET /v1/events", func(w http.ResponseWriter, r *http.Request) {
		var afterSeq uint64
		if raw := strings.TrimSpace(r.URL.Query().Get("after_seq")); raw != "" {
			_, _ = fmt.Sscanf(raw, "%d", &afterSeq)
		}
		m.mu.Lock()
		seq := m.nextSeq
		out := make([]im.WireEvent, 0, len(m.events))
		for _, ev := range m.events {
			if ev.Seq > afterSeq {
				out = append(out, ev)
			}
		}
		m.mu.Unlock()
		writePickerMockJSON(w, http.StatusOK, map[string]any{
			"events":   out,
			"next_seq": seq,
			"has_more": false,
		})
	})
	mux.HandleFunc("GET /v1/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wmu := &sync.Mutex{}
		m.mu.Lock()
		m.wsConns[conn] = wmu
		latestSeq := m.nextSeq
		devID := m.selfDeviceID
		memID := m.selfMemberID
		m.mu.Unlock()

		defer func() {
			m.mu.Lock()
			delete(m.wsConns, conn)
			m.mu.Unlock()
			_ = conn.Close()
		}()

		writeFrame := func(v any) error {
			wmu.Lock()
			defer wmu.Unlock()
			return conn.WriteJSON(v)
		}

		if err := writeFrame(im.WSHelloFrame{
			Type:                "hello",
			DeviceID:            devID,
			MemberID:            memID,
			LatestSeq:           latestSeq,
			HeartbeatIntervalMs: 30000,
			ServerTime:          im.NowTimestamp(),
		}); err != nil {
			return
		}
		if err := writeFrame(im.WSReplayCompleteFrame{
			Type:       "replay.complete",
			ThroughSeq: latestSeq,
			HasMore:    false,
		}); err != nil {
			return
		}
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})

	m.server = httptest.NewServer(mux)
	t.Cleanup(func() {
		m.mu.Lock()
		conns := make([]*websocket.Conn, 0, len(m.wsConns))
		for c := range m.wsConns {
			conns = append(conns, c)
		}
		m.wsConns = nil
		m.mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
		m.server.Close()
	})
	return m
}

func writePickerMockJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (m *mockCompanyIMServerForPicker) record(method, path string, body map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.requests = append(m.requests, recordedCompanyRequest{
		Method: method,
		Path:   path,
		Body:   body,
	})
}

func (m *mockCompanyIMServerForPicker) recorded() []recordedCompanyRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]recordedCompanyRequest, len(m.requests))
	copy(out, m.requests)
	return out
}

func (m *mockCompanyIMServerForPicker) pushMemberUpdated(wm im.WireMember, reason string) error {
	payload, _ := json.Marshal(im.WireMemberUpdatedPayload{
		Member: wm,
		Reason: reason,
	})
	m.mu.Lock()
	m.members[wm.ID] = wm
	m.nextSeq++
	seq := m.nextSeq
	frame := im.WireEvent{
		Seq:        seq,
		EventID:    fmt.Sprintf("evt_%d", seq),
		Type:       im.WireEventMemberUpdated,
		OccurredAt: im.NowTimestamp(),
		Payload:    payload,
	}
	m.events = append(m.events, frame)
	type connEntry struct {
		c  *websocket.Conn
		mu *sync.Mutex
	}
	conns := make([]connEntry, 0, len(m.wsConns))
	for c, wmu := range m.wsConns {
		conns = append(conns, connEntry{c: c, mu: wmu})
	}
	m.mu.Unlock()

	for _, ce := range conns {
		ce.mu.Lock()
		err := ce.c.WriteJSON(frame)
		ce.mu.Unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

func waitForCompanyIMConnected(t *testing.T, svc *im.Service, srv *mockCompanyIMServerForPicker) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		// The socket first: the service also counts as connected after the first download, before it opens the socket.
		srv.mu.Lock()
		wsCount := len(srv.wsConns)
		srv.mu.Unlock()
		st, err := svc.Status(context.Background())
		if err == nil && st.State == im.AccountStateEnrolled && st.ConnectionState == im.ConnConnected && wsCount > 0 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	st, _ := svc.Status(context.Background())
	t.Fatalf("timed out waiting for Company IM connected state; got %+v", st)
}

func TestRemoteBotPicker_UnenrolledAndEnrolledDirectoryFiltering(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	localBot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Local Worker Bot"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, localBot, nil)

	// 1. Unenrolled: GET /api/pa/remote-bots MUST return 200 {"items":[]}.
	recUnenrolled := httptest.NewRecorder()
	h.ServeHTTP(recUnenrolled, httptest.NewRequest(http.MethodGet, "/api/pa/remote-bots", nil))
	if recUnenrolled.Code != http.StatusOK {
		t.Fatalf("unenrolled GET /api/pa/remote-bots status=%d body=%s", recUnenrolled.Code, recUnenrolled.Body.String())
	}
	var unenrolledResp struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(recUnenrolled.Body.Bytes(), &unenrolledResp); err != nil {
		t.Fatalf("decode unenrolled remote-bots: %v", err)
	}
	if unenrolledResp.Items == nil || len(unenrolledResp.Items) != 0 {
		t.Fatalf("expected empty items array when unenrolled, got %#v", unenrolledResp.Items)
	}

	// Unenrolled local channel creation + invalid bot rejection works cleanly.
	recBadCreate := httptest.NewRecorder()
	h.ServeHTTP(recBadCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels",
		strings.NewReader(`{"title":"bad-local","clientKey":"ck-bad","memberIds":["nonexistent_bot"]}`)))
	if recBadCreate.Code != http.StatusNotFound {
		t.Fatalf("expected 404 creating channel with unknown bot, got %d body=%s", recBadCreate.Code, recBadCreate.Body.String())
	}

	// 2. Enroll with mock Company IM server containing humans, local-device bot,
	//    active remote bots (including private DM policy), and offboarded remote bot.
	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-picker-1",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	recEnrolled := httptest.NewRecorder()
	h.ServeHTTP(recEnrolled, httptest.NewRequest(http.MethodGet, "/api/pa/remote-bots", nil))
	if recEnrolled.Code != http.StatusOK {
		t.Fatalf("enrolled GET /api/pa/remote-bots status=%d body=%s", recEnrolled.Code, recEnrolled.Body.String())
	}
	var enrolledResp struct {
		Items []struct {
			MemberID              string `json:"memberId"`
			EnvironmentID         string `json:"environmentId"`
			EnvironmentName       string `json:"environmentName"`
			RemoteBotID           string `json:"remoteBotId"`
			Name                  string `json:"name"`
			Icon                  string `json:"icon"`
			Color                 string `json:"color"`
			Connected             bool   `json:"connected"`
			AllowExternalChannels bool   `json:"allowExternalChannels"`
			Status                string `json:"status"`
			Handle                string `json:"handle"`
			HostDeviceID          string `json:"hostDeviceId"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recEnrolled.Body.Bytes(), &enrolledResp); err != nil {
		t.Fatalf("decode enrolled remote-bots: %v", err)
	}
	if len(enrolledResp.Items) != 2 {
		t.Fatalf("expected exactly 2 active remote bots (Scout B, Coder C), got %d: %+v", len(enrolledResp.Items), enrolledResp.Items)
	}

	byID := map[string]int{}
	for i, it := range enrolledResp.Items {
		byID[it.MemberID] = i
	}
	idxB, hasB := byID["mem_remote_bot_b"]
	idxC, hasC := byID["mem_remote_bot_c"]
	if !hasB || !hasC {
		t.Fatalf("expected mem_remote_bot_b and mem_remote_bot_c, got %+v", enrolledResp.Items)
	}
	botB := enrolledResp.Items[idxB]
	if botB.Name != "Scout B" || botB.EnvironmentName != "Mac Studio B" || botB.EnvironmentID != "dev_mac_studio_b" ||
		botB.RemoteBotID != "mem_remote_bot_b" || !botB.Connected || !botB.AllowExternalChannels ||
		botB.Status != "online" || botB.Handle != "scout_b" || botB.HostDeviceID != "dev_mac_studio_b" {
		t.Fatalf("unexpected remote bot B metadata: %+v", botB)
	}
	botC := enrolledResp.Items[idxC]
	if botC.Name != "Coder C" || botC.EnvironmentName != "Linux Server C" || botC.EnvironmentID != "dev_linux_c" || !botC.Connected {
		t.Fatalf("unexpected remote bot C metadata: %+v", botC)
	}

	// Verify POST /api/pa/remote-bots/link resolves Company IM remote bot cleanly (200) and rejects unknown (404).
	recLink := httptest.NewRecorder()
	h.ServeHTTP(recLink, httptest.NewRequest(http.MethodPost, "/api/pa/remote-bots/link",
		strings.NewReader(`{"environmentId":"dev_mac_studio_b","remoteBotId":"mem_remote_bot_b"}`)))
	if recLink.Code != http.StatusOK {
		t.Fatalf("POST /api/pa/remote-bots/link status=%d body=%s", recLink.Code, recLink.Body.String())
	}
	recBadLink := httptest.NewRecorder()
	h.ServeHTTP(recBadLink, httptest.NewRequest(http.MethodPost, "/api/pa/remote-bots/link",
		strings.NewReader(`{"environmentId":"dev_unknown","remoteBotId":"no_such_bot"}`)))
	if recBadLink.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown link target, got %d", recBadLink.Code)
	}

	// Verify GET /api/pa/bots/<remote-id>/tasks returns 200 empty (zero 404s).
	recTasks := httptest.NewRecorder()
	h.ServeHTTP(recTasks, httptest.NewRequest(http.MethodGet, "/api/pa/bots/mem_remote_bot_b/tasks", nil))
	if recTasks.Code != http.StatusOK {
		t.Fatalf("expected 200 for remote bot /tasks, got %d body=%s", recTasks.Code, recTasks.Body.String())
	}
}

func TestRemoteBotPicker_ChannelCreationMembershipOutboxAndMentions(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	localBot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Local Reviewer"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, localBot, nil)

	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-picker-2",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	// Publish the local bot to Company IM so it carries a verified remote member_id.
	if _, err := rt.IM.PublishBots(ctx, []string{localBot.ID}, true); err != nil {
		t.Fatalf("PublishBots(localBot): %v", err)
	}

	// 1. POST /api/pa/channels with mixed published local + remote initial memberIds -> ScopeCompany + POST /v1/conversations.
	createPayload, _ := json.Marshal(map[string]any{
		"title":     "cross-device-ops",
		"clientKey": "ck-create-1",
		"memberIds": []string{localBot.ID, "mem_remote_bot_b"},
	})
	recCreate := httptest.NewRecorder()
	h.ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(createPayload)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/channels status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created struct {
		ChannelID string `json:"channelId"`
		Epoch     string `json:"epoch"`
	}
	if err := json.Unmarshal(recCreate.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create channel: %v", err)
	}

	if _, err := rt.IM.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox after create: %v", err)
	}

	scope, _, err := rt.IM.Store().GetConversationScope(ctx, created.ChannelID)
	if err != nil || scope != im.ScopeCompany {
		t.Fatalf("expected ScopeCompany channel, got scope=%q err=%v", scope, err)
	}

	// Verify POST /v1/conversations was sent with mem_remote_bot_b and local bot.
	reqs := srv.recorded()
	var foundCreate bool
	for _, rq := range reqs {
		if rq.Method == http.MethodPost && rq.Path == "/v1/conversations" {
			foundCreate = true
			rawMids, _ := rq.Body["member_ids"].([]any)
			midSet := map[string]bool{}
			for _, v := range rawMids {
				if s, ok := v.(string); ok {
					midSet[s] = true
				}
			}
			if !midSet["mem_remote_bot_b"] {
				t.Fatalf("POST /v1/conversations missing mem_remote_bot_b: %+v", rq.Body)
			}
		}
	}
	if !foundCreate {
		t.Fatalf("expected POST /v1/conversations in recorded requests: %+v", reqs)
	}

	// 2. GET /api/pa/channels projects remote bot metadata cleanly (not opaque IDs).
	recList := httptest.NewRecorder()
	h.ServeHTTP(recList, httptest.NewRequest(http.MethodGet, "/api/pa/channels", nil))
	if recList.Code != http.StatusOK {
		t.Fatalf("GET /api/pa/channels status=%d body=%s", recList.Code, recList.Body.String())
	}
	var dirResp struct {
		Items []struct {
			ChannelID string `json:"channelId"`
			Members   []struct {
				Kind   string `json:"kind"`
				ID     string `json:"id"`
				Name   string `json:"name"`
				Remote *struct {
					EnvironmentID   string `json:"environmentId"`
					EnvironmentName string `json:"environmentName"`
					RemoteBotID     string `json:"remoteBotId"`
					Connected       bool   `json:"connected"`
				} `json:"remote"`
			} `json:"members"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &dirResp); err != nil {
		t.Fatalf("decode channels list: %v", err)
	}
	var foundRemoteInRoster bool
	for _, ch := range dirResp.Items {
		if ch.ChannelID != created.ChannelID {
			continue
		}
		for _, m := range ch.Members {
			if m.ID == "mem_remote_bot_b" {
				foundRemoteInRoster = true
				if m.Kind != "bot" || m.Name != "Scout B" || m.Remote == nil ||
					m.Remote.EnvironmentName != "Mac Studio B" || m.Remote.EnvironmentID != "dev_mac_studio_b" || !m.Remote.Connected {
					t.Fatalf("unexpected remote bot roster projection: %+v", m)
				}
			}
		}
	}
	if !foundRemoteInRoster {
		t.Fatalf("remote bot mem_remote_bot_b missing from GET /api/pa/channels roster")
	}

	// 3. Invalid membership writes MUST return 4xx (not 500).
	for _, tc := range []struct {
		name       string
		botID      string
		wantStatus int
	}{
		{"unknown_bot", "unknown_bot_999", http.StatusNotFound},
		{"human_member", "mem_human_alice", http.StatusBadRequest},
		{"offboarded_bot", "mem_remote_bot_offboarded", http.StatusConflict},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut,
			"/api/pa/channels/"+created.ChannelID+"/members/"+tc.botID,
			strings.NewReader(`{"action":"add"}`)))
		if rec.Code != tc.wantStatus {
			t.Fatalf("%s: expected HTTP %d, got %d body=%s", tc.name, tc.wantStatus, rec.Code, rec.Body.String())
		}
	}

	// 4. PUT /api/pa/channels/:id/members/mem_remote_bot_c -> POST /v1/conversations/{id}/members.
	recAdd := httptest.NewRecorder()
	h.ServeHTTP(recAdd, httptest.NewRequest(http.MethodPut,
		"/api/pa/channels/"+created.ChannelID+"/members/mem_remote_bot_c",
		strings.NewReader(`{"action":"add"}`)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("PUT add remote bot C status=%d body=%s", recAdd.Code, recAdd.Body.String())
	}
	if _, err := rt.IM.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox after add: %v", err)
	}

	// 5. DELETE /api/pa/channels/:id/members/mem_remote_bot_c -> DELETE /v1/conversations/{id}/members/mem_remote_bot_c.
	recDel := httptest.NewRecorder()
	h.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete,
		"/api/pa/channels/"+created.ChannelID+"/members/mem_remote_bot_c", nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE remote bot C status=%d body=%s", recDel.Code, recDel.Body.String())
	}
	if _, err := rt.IM.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox after delete: %v", err)
	}

	// 6. POST /api/pa/channels/:id/messages with @mention of remote bot B (explicit mentionedBotIds + manual @handle).
	recMsg1 := httptest.NewRecorder()
	h.ServeHTTP(recMsg1, httptest.NewRequest(http.MethodPost,
		"/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"@Scout B please run diagnostics","clientKey":"ck-msg-1","mentionedBotIds":["mem_remote_bot_b"]}`)))
	if recMsg1.Code != http.StatusOK {
		t.Fatalf("POST message #1 status=%d body=%s", recMsg1.Code, recMsg1.Body.String())
	}
	recMsg2 := httptest.NewRecorder()
	h.ServeHTTP(recMsg2, httptest.NewRequest(http.MethodPost,
		"/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"hey @scout_b check logs","clientKey":"ck-msg-2","mentionedBotIds":[]}`)))
	if recMsg2.Code != http.StatusOK {
		t.Fatalf("POST message #2 status=%d body=%s", recMsg2.Code, recMsg2.Body.String())
	}
	if _, err := rt.IM.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox after messages: %v", err)
	}

	// Verify all expected outbox requests reached the Company IM server!
	allReqs := srv.recorded()
	var foundAddC, foundDelC bool
	var msgMentionCount int
	for _, rq := range allReqs {
		if rq.Method == http.MethodPost && strings.HasSuffix(rq.Path, "/members") {
			rawMids, _ := rq.Body["member_ids"].([]any)
			for _, v := range rawMids {
				if v == "mem_remote_bot_c" {
					foundAddC = true
				}
			}
		}
		if rq.Method == http.MethodDelete && strings.HasSuffix(rq.Path, "/members/mem_remote_bot_c") {
			foundDelC = true
		}
		if rq.Method == http.MethodPost && strings.HasSuffix(rq.Path, "/messages") {
			rawMentions, _ := rq.Body["mentions"].([]any)
			for _, v := range rawMentions {
				if v == "mem_remote_bot_b" {
					msgMentionCount++
				}
			}
		}
	}
	if !foundAddC {
		t.Fatalf("expected POST /v1/conversations/{id}/members for mem_remote_bot_c; got %+v", allReqs)
	}
	if !foundDelC {
		t.Fatalf("expected DELETE /v1/conversations/{id}/members/mem_remote_bot_c; got %+v", allReqs)
	}
	if msgMentionCount != 2 {
		t.Fatalf("expected 2 outbox messages carrying mentions=[mem_remote_bot_b], got %d (reqs=%+v)", msgMentionCount, allReqs)
	}

	// 7. Verify GET /api/pa/channels/:id/history projects mentionedBotIds with mem_remote_bot_b.
	recHist := httptest.NewRecorder()
	h.ServeHTTP(recHist, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+created.ChannelID+"/history", nil))
	if recHist.Code != http.StatusOK {
		t.Fatalf("GET history status=%d body=%s", recHist.Code, recHist.Body.String())
	}
	var histResp struct {
		Items []struct {
			Text            string   `json:"text"`
			MentionedBotIDs []string `json:"mentionedBotIds"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recHist.Body.Bytes(), &histResp); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(histResp.Items) != 2 {
		t.Fatalf("expected 2 history messages, got %d", len(histResp.Items))
	}
	for i, it := range histResp.Items {
		if len(it.MentionedBotIDs) != 1 || it.MentionedBotIDs[0] != "mem_remote_bot_b" {
			t.Fatalf("history item %d expected mentionedBotIds=[mem_remote_bot_b], got %+v", i, it.MentionedBotIDs)
		}
	}
}

func TestRemoteBotPicker_LiveMemberUpdatedRefreshesDirectory(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)
	srv := newMockCompanyIMServerForPicker(t)

	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-picker-live",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	// Push a brand new remote bot joining on Device D over Company IM WS.
	devD := "dev_workstation_d"
	labelD := "Workstation D"
	now := im.NowTimestamp()
	if err := srv.pushMemberUpdated(im.WireMember{
		ID:           "mem_remote_bot_d",
		Kind:         im.MemberKindBot,
		Handle:       "analyst_d",
		DisplayName:  "Analyst D",
		Status:       im.MemberStatusActive,
		HostDeviceID: &devD,
		HostLabel:    &labelD,
		Metadata:     json.RawMessage(`{"dm_visibility":"private","host_machine_id":"dev_workstation_d"}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}, "onboarded"); err != nil {
		t.Fatalf("pushMemberUpdated: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/remote-bots", nil))
		if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"mem_remote_bot_d"`) &&
			strings.Contains(rec.Body.String(), `"Workstation D"`) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for newly onboarded remote bot mem_remote_bot_d in GET /api/pa/remote-bots")
}

func TestRemoteBotPicker_P1_1_BoundaryAwareMentionsAndMemberIntersection(t *testing.T) {
	// 1. Pure unit assertions on resolveChannelMentions covering prefix collisions,
	//    email addresses, dotted domains, sentence punctuation, duplicate names, and non-members.
	members := []im.Member{
		{ID: "mem_scout", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "scout", DisplayName: "Scout"},
		{ID: "mem_scout_b", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "scout_b", DisplayName: "Scout B"},
		{ID: "mem_inactive", Kind: im.MemberKindBot, Status: im.MemberStatusOffboarded, Handle: "retired", DisplayName: "Retired"},
		{ID: "mem_human", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
		{ID: "mem_dup_1", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper1", DisplayName: "Helper"},
		{ID: "mem_dup_2", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helper2", DisplayName: "Helper"},
	}

	assertEqual := func(name string, got, want []string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("%s: got %v want %v", name, got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("%s: got %v want %v", name, got, want)
			}
		}
	}

	assertEqual("handle_prefix_collision", resolveChannelMentions("hey @scout_b check this", nil, members), []string{"mem_scout_b"})
	assertEqual("display_name_prefix_collision", resolveChannelMentions("hey @Scout B check this", nil, members), []string{"mem_scout_b"})
	assertEqual("explicit_pick_no_prefix_leak", resolveChannelMentions("@Scout B run tests", []string{"mem_scout_b"}, members), []string{"mem_scout_b"})
	assertEqual("email_rejected", resolveChannelMentions("contact foo@scout.example or user.name@scout_b.com", nil, members), nil)
	assertEqual("dotted_domain_rejected", resolveChannelMentions("check @scout.example for docs", nil, members), nil)
	assertEqual("sentence_period_allowed", resolveChannelMentions("please check @scout. Thanks!", nil, members), []string{"mem_scout"})
	assertEqual("both_distinct_mentions", resolveChannelMentions("@scout and @scout_b please review", nil, members), []string{"mem_scout", "mem_scout_b"})
	assertEqual("non_member_and_inactive_dropped", resolveChannelMentions("plain text", []string{"mem_outsider", "mem_inactive", "mem_human", "mem_scout_b"}, members), []string{"mem_scout_b"})
	assertEqual("ambiguous_display_name_skipped_without_explicit_pick", resolveChannelMentions("@Helper take this", nil, members), nil)
	assertEqual("duplicate_name_explicit_pick_wins", resolveChannelMentions("@Helper take this", []string{"mem_dup_2"}, members), []string{"mem_dup_2"})

	// Handle priority over display name: Bot A handle="scout" (name "Alpha"), Bot B handle="other" (name "Scout") -> @scout wakes ONLY Bot A.
	handleVsDisplayMembers := []im.Member{
		{ID: "mem_handle_owner", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "scout", DisplayName: "Alpha"},
		{ID: "mem_display_twin", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "other_bot", DisplayName: "Scout"},
	}
	assertEqual("handle_wins_over_display_name", resolveChannelMentions("@scout please review", nil, handleVsDisplayMembers), []string{"mem_handle_owner"})

	// 2. End-to-end HTTP + outbox verification with prefix-colliding local bot "scout"
	//    and remote bot "scout_b", plus non-member remote bot "mem_remote_bot_c".
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	localScout, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Scout"})
	if err != nil {
		t.Fatalf("CreateBot Scout: %v", err)
	}
	if _, err := rt.IM.RegisterLocalBot(ctx, localScout.ID, "scout", "Scout"); err != nil {
		t.Fatalf("RegisterLocalBot scout: %v", err)
	}

	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-p1-1",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)
	if _, err := rt.IM.PublishBots(ctx, []string{localScout.ID}, true); err != nil {
		t.Fatalf("PublishBots(localScout): %v", err)
	}

	// Channel has localScout ("scout") and mem_remote_bot_b ("scout_b"), NOT mem_remote_bot_c.
	createBody, _ := json.Marshal(map[string]any{
		"title":     "mention-boundaries",
		"clientKey": "ck-p1-1-create",
		"memberIds": []string{localScout.ID, "mem_remote_bot_b"},
	})
	recCreate := httptest.NewRecorder()
	h.ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(createBody)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("create channel status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created struct {
		ChannelID string `json:"channelId"`
	}
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)

	// Message 1: @scout_b + non-member explicit ID mem_remote_bot_c -> ONLY mem_remote_bot_b!
	recM1 := httptest.NewRecorder()
	h.ServeHTTP(recM1, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"@scout_b run check","clientKey":"ck-p1-1-m1","mentionedBotIds":["mem_remote_bot_c"]}`)))
	if recM1.Code != http.StatusOK {
		t.Fatalf("post m1 status=%d body=%s", recM1.Code, recM1.Body.String())
	}

	// Message 2: email@scout.example -> ZERO mentions!
	recM2 := httptest.NewRecorder()
	h.ServeHTTP(recM2, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"reach out to email@scout.example","clientKey":"ck-p1-1-m2","mentionedBotIds":[]}`)))
	if recM2.Code != http.StatusOK {
		t.Fatalf("post m2 status=%d body=%s", recM2.Code, recM2.Body.String())
	}

	if _, err := rt.IM.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}

	var sentMsgs []recordedCompanyRequest
	for _, rq := range srv.recorded() {
		if rq.Method == http.MethodPost && strings.HasSuffix(rq.Path, "/messages") {
			sentMsgs = append(sentMsgs, rq)
		}
	}
	if len(sentMsgs) != 2 {
		t.Fatalf("expected 2 flushed messages, got %d: %+v", len(sentMsgs), sentMsgs)
	}
	m1Mentions, _ := sentMsgs[0].Body["mentions"].([]any)
	if len(m1Mentions) != 1 || m1Mentions[0] != "mem_remote_bot_b" {
		t.Fatalf("expected m1 mentions=[mem_remote_bot_b] only (no scout prefix leak or non-member c), got %+v", sentMsgs[0].Body["mentions"])
	}
	if m2Mentions, ok := sentMsgs[1].Body["mentions"].([]any); ok && len(m2Mentions) != 0 {
		t.Fatalf("expected m2 email text to have 0 mentions, got %+v", m2Mentions)
	}
}

func TestRemoteBotPicker_P1_2_RejectRemoteBotInviteToLocalOnlyChannel(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	// 1. Create a local-only channel BEFORE enrolling in Company IM.
	recCreate := httptest.NewRecorder()
	h.ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels",
		strings.NewReader(`{"title":"pre-enroll-local","clientKey":"ck-local-only-1"}`)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("create local channel status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created struct {
		ChannelID string `json:"channelId"`
	}
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)

	scope, _, err := rt.IM.Store().GetConversationScope(ctx, created.ChannelID)
	if err != nil || scope != im.ScopeLocal {
		t.Fatalf("expected ScopeLocal channel before enrollment, got scope=%q err=%v", scope, err)
	}

	// 2. Enroll in Company IM so mem_remote_bot_b is active in directory.
	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-p1-2",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	// 3. Attempting to invite remote bot to the local-only channel via PA HTTP MUST fail with 409 Conflict.
	recAdd := httptest.NewRecorder()
	h.ServeHTTP(recAdd, httptest.NewRequest(http.MethodPut,
		"/api/pa/channels/"+created.ChannelID+"/members/mem_remote_bot_b",
		strings.NewReader(`{"action":"add"}`)))
	if recAdd.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict inviting remote bot to local-only channel, got %d body=%s", recAdd.Code, recAdd.Body.String())
	}

	// 4. Direct im.Service.AddMembers MUST also reject with HostErrLocalOnly (403).
	if _, addErr := rt.IM.AddMembers(ctx, created.ChannelID, []string{"mem_remote_bot_b"}); addErr == nil {
		t.Fatalf("expected im.Service.AddMembers to reject remote bot on local-only channel")
	}

	// 5. Membership MUST remain unchanged (remote bot NOT present) and zero outbox member mutations enqueued.
	members, err := rt.IM.ListChannelMembers(ctx, created.ChannelID)
	if err != nil {
		t.Fatalf("ListChannelMembers: %v", err)
	}
	for _, m := range members {
		if m.ID == "mem_remote_bot_b" {
			t.Fatalf("remote bot mem_remote_bot_b leaked into local-only channel membership!")
		}
	}
	for _, rq := range srv.recorded() {
		if strings.HasSuffix(rq.Path, "/members") {
			t.Fatalf("unexpected remote member sync request for local-only channel: %+v", rq)
		}
	}
}

func TestRemoteBotPicker_P1_4_RemoteBotDirectoryCapAligned(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-p1-4",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	// Seed 1,025 remote bots into the active company enrollment scope.
	acc, err := rt.IM.Store().GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount: %v", err)
	}
	hostLabel := "Cluster B"
	for i := 0; i < im.MaxRemoteBotsList+25; i++ {
		id := fmt.Sprintf("mem_cap_bot_%04d", i)
		m := im.Member{
			ID:          id,
			RemoteID:    id,
			Locality:    "remote",
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      fmt.Sprintf("cap_bot_%04d", i),
			DisplayName: fmt.Sprintf("Cap Bot %04d", i),
			HostLabel:   &hostLabel,
			IsLocal:     false,
			SyncState:   im.SyncStateSynced,
		}
		if err := rt.IM.Store().UpsertMemberScoped(ctx, m, im.ScopeCompany, acc.EnrollmentID); err != nil {
			t.Fatalf("UpsertMemberScoped %d: %v", i, err)
		}
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/remote-bots", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/pa/remote-bots status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Items []struct {
			MemberID string `json:"memberId"`
			Name     string `json:"name"`
		} `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode remote-bots: %v", err)
	}
	if len(resp.Items) != im.MaxRemoteBotsList {
		t.Fatalf("expected remote-bots capped at %d, got %d", im.MaxRemoteBotsList, len(resp.Items))
	}
	// Verify deterministic lexicographical ordering by display name.
	if resp.Items[0].Name != "Cap Bot 0000" {
		t.Fatalf("expected deterministic first item Cap Bot 0000, got %+v", resp.Items[0])
	}
}

func TestRemoteBotPicker_P1_2_RejectUnpublishedLocalBotInCompanyChannel(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	localBot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Unpublished Local"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, localBot, nil)

	// 1. Before enrollment (ScopeLocal), creating a local channel with an unpublished local bot MUST succeed.
	localCreateBody, _ := json.Marshal(map[string]any{
		"title":     "local-only-works",
		"clientKey": "ck-local-unpublished",
		"memberIds": []string{localBot.ID},
	})
	recLocal := httptest.NewRecorder()
	h.ServeHTTP(recLocal, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(localCreateBody)))
	if recLocal.Code != http.StatusCreated {
		t.Fatalf("unenrolled local channel with local bot failed: status=%d body=%s", recLocal.Code, recLocal.Body.String())
	}

	// 2. Enroll in Company IM (localBot is STILL unpublished).
	srv := newMockCompanyIMServerForPicker(t)
	if _, err := rt.IM.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "code-r2-p1-2",
		DeviceLabel:    "MacBook A",
	}); err != nil {
		t.Fatalf("IM.Enroll: %v", err)
	}
	waitForCompanyIMConnected(t, rt.IM, srv)

	// 3. Atomic POST /api/pa/channels with unpublished local bot + remote bot MUST fail with 409 Conflict
	//    and leave ZERO broken company channels and ZERO outbox entries.
	badCreateBody, _ := json.Marshal(map[string]any{
		"title":     "should-not-create",
		"clientKey": "ck-company-unpublished",
		"memberIds": []string{localBot.ID, "mem_remote_bot_b"},
	})
	recBadCreate := httptest.NewRecorder()
	h.ServeHTTP(recBadCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(badCreateBody)))
	if recBadCreate.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict creating company channel with unpublished local bot, got %d body=%s", recBadCreate.Code, recBadCreate.Body.String())
	}
	var badCreateErr struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(recBadCreate.Body.Bytes(), &badCreateErr); err != nil {
		t.Fatalf("decode create error: %v body=%s", err, recBadCreate.Body.String())
	}
	if !strings.Contains(badCreateErr.Error, "Unpublished Local") || !strings.Contains(badCreateErr.Error, "local channel") || strings.Contains(badCreateErr.Error, "Settings > Company IM") {
		t.Fatalf("expected create error to name bot and explain local-only channel constraint, got %q", badCreateErr.Error)
	}
	for _, rq := range srv.recorded() {
		if rq.Method == http.MethodPost && rq.Path == "/v1/conversations" {
			t.Fatalf("expected ZERO POST /v1/conversations for rejected unpublished local bot, got %+v", rq)
		}
	}
	outboxItems, err := rt.IM.Store().ListOutbox(ctx, "pending", "in_flight", "failed")
	if err != nil {
		t.Fatalf("ListOutbox: %v", err)
	}
	if len(outboxItems) != 0 {
		t.Fatalf("expected 0 outbox items after rejected atomic create, got %d", len(outboxItems))
	}

	// 4. Create a valid remote-only company channel, then reject adding unpublished localBot via PUT /members.
	validRemoteOnlyBody, _ := json.Marshal(map[string]any{
		"title":     "remote-only-ok",
		"clientKey": "ck-remote-only",
		"memberIds": []string{"mem_remote_bot_b"},
	})
	recRemoteOnly := httptest.NewRecorder()
	h.ServeHTTP(recRemoteOnly, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(validRemoteOnlyBody)))
	if recRemoteOnly.Code != http.StatusCreated {
		t.Fatalf("expected 201 for remote-only company channel, got %d body=%s", recRemoteOnly.Code, recRemoteOnly.Body.String())
	}
	var remoteOnly struct {
		ChannelID string `json:"channelId"`
	}
	_ = json.Unmarshal(recRemoteOnly.Body.Bytes(), &remoteOnly)

	recBadAdd := httptest.NewRecorder()
	h.ServeHTTP(recBadAdd, httptest.NewRequest(http.MethodPut,
		"/api/pa/channels/"+remoteOnly.ChannelID+"/members/"+localBot.ID,
		strings.NewReader(`{"action":"add"}`)))
	if recBadAdd.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict adding unpublished local bot to company channel, got %d body=%s", recBadAdd.Code, recBadAdd.Body.String())
	}
	var badAddErr struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(recBadAdd.Body.Bytes(), &badAddErr); err != nil {
		t.Fatalf("decode add error: %v body=%s", err, recBadAdd.Body.String())
	}
	if !strings.Contains(badAddErr.Error, "Unpublished Local") || !strings.Contains(badAddErr.Error, "local channel") || strings.Contains(badAddErr.Error, "Settings > Company IM") {
		t.Fatalf("expected add error to name bot and explain local-only channel constraint, got %q", badAddErr.Error)
	}

	// 5. Publish localBot -> now atomic create with [localBot.ID, mem_remote_bot_b] succeeds end-to-end
	//    against the strict mock Company IM server and flushes with 0 failed outbox items.
	if _, err := rt.IM.PublishBots(ctx, []string{localBot.ID}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	goodCreateBody, _ := json.Marshal(map[string]any{
		"title":     "published-mixed-ok",
		"clientKey": "ck-company-published",
		"memberIds": []string{localBot.ID, "mem_remote_bot_b"},
	})
	recGoodCreate := httptest.NewRecorder()
	h.ServeHTTP(recGoodCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels", bytes.NewReader(goodCreateBody)))
	if recGoodCreate.Code != http.StatusCreated {
		t.Fatalf("expected 201 for published local + remote company channel, got %d body=%s", recGoodCreate.Code, recGoodCreate.Body.String())
	}
	flushRes, err := rt.IM.FlushOutbox(ctx)
	if err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}
	if flushRes.Failed != 0 || flushRes.Remaining != 0 {
		t.Fatalf("expected clean outbox flush with 0 failed/remaining, got %+v", flushRes)
	}

	// Confirm the flushed POST /v1/conversations for published-mixed-ok carried server member IDs (never raw bot_<id>).
	var verifiedServerMembers bool
	for _, rq := range srv.recorded() {
		if rq.Method == http.MethodPost && rq.Path == "/v1/conversations" && rq.Body["name"] == "published-mixed-ok" {
			rawMids, _ := rq.Body["member_ids"].([]any)
			hasSrvBot := false
			hasRemoteB := false
			for _, v := range rawMids {
				s, _ := v.(string)
				if strings.HasPrefix(s, "bot_") {
					t.Fatalf("leaked unmapped local bot ID %q into POST /v1/conversations: %+v", s, rawMids)
				}
				if strings.HasPrefix(s, "mem_srv_bot_") {
					hasSrvBot = true
				}
				if s == "mem_remote_bot_b" {
					hasRemoteB = true
				}
			}
			if !hasSrvBot || !hasRemoteB {
				t.Fatalf("expected published server bot ID and mem_remote_bot_b, got %+v", rawMids)
			}
			verifiedServerMembers = true
		}
	}
	if !verifiedServerMembers {
		t.Fatalf("did not observe flushed POST /v1/conversations for published-mixed-ok")
	}
}

func TestRemoteBotSummary_AvatarURLFromMetadata(t *testing.T) {
	host := "US Gian"
	base := func(meta string) im.RemoteBotDirectoryEntry {
		return im.RemoteBotDirectoryEntry{
			Member: im.Member{
				ID:          "mem_remote_av",
				Kind:        im.MemberKindBot,
				Status:      im.MemberStatusActive,
				Handle:      "remote-av",
				DisplayName: "Remote AV",
				HostLabel:   &host,
				Metadata:    json.RawMessage(meta),
			},
			HostDeviceID: "dev_us",
			Connected:    true,
		}
	}

	// Short image look dataUrl / URL -> included.
	gotLook := remoteBotSummaryFromEntry(base(`{"look":{"kind":"image","color":"azure","dataUrl":"https://cdn.example/bot.png"}}`))
	if gotLook["avatarUrl"] != "https://cdn.example/bot.png" {
		t.Fatalf("expected avatarUrl from metadata.look.dataUrl, got %v", gotLook["avatarUrl"])
	}

	// Oversized dataUrl (> 2048 bytes) -> omitted to satisfy strict remoteBotSummarySchema.avatarUrl.
	huge := "data:image/png;base64," + strings.Repeat("A", 2100)
	gotHuge := remoteBotSummaryFromEntry(base(`{"look":{"kind":"image","color":"azure","dataUrl":"` + huge + `"}}`))
	if _, exists := gotHuge["avatarUrl"]; exists {
		t.Fatalf("expected oversized dataUrl to be omitted from avatarUrl")
	}

	// Fallback to metadata.avatar_url when look is absent.
	gotFallback := remoteBotSummaryFromEntry(base(`{"avatar_url":"https://cdn.example/fallback.png"}`))
	if gotFallback["avatarUrl"] != "https://cdn.example/fallback.png" {
		t.Fatalf("expected avatarUrl from metadata.avatar_url, got %v", gotFallback["avatarUrl"])
	}

	// Letter look -> no avatarUrl.
	gotLetter := remoteBotSummaryFromEntry(base(`{"look":{"kind":"letter","color":"rose"}}`))
	if _, exists := gotLetter["avatarUrl"]; exists {
		t.Fatalf("expected no avatarUrl for letter look, got %v", gotLetter["avatarUrl"])
	}
}
