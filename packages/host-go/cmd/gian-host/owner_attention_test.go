package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// What a desktop hears from a whole Host: notifications, what takes them away, and the number.
func TestADesktopHearsAboutMessagesAndSessions(t *testing.T) {
	h := newWorkerHost(t)
	ctx := context.Background()
	bot := h.assistant("Ada")
	h.eventually("the bot", func() bool { _, ok := h.m45.IMV2.LookupLocalBot(bot.ID); return ok })
	dm, _, err := h.m45.IMV2.OpenLocalDM(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	h.m45.RegisterExtraRoutes(mux)
	mux.Handle("/ws", h.hub)
	server := httptest.NewServer(mux)
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.WriteJSON(chatJSON{"type": "auth", "token": "dev-token", "client": "attention"}); err != nil {
		t.Fatal(err)
	}
	// until reads frames up to one that fits. The number is told on its own, a moment after what it
	// counts, and may overtake it: until keeps the numbers that it passes over.
	var passed []any
	until := func(what string, fits func(chatJSON) bool) chatJSON {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		for {
			var frame chatJSON
			if err := conn.ReadJSON(&frame); err != nil {
				t.Fatalf("%s: %v", what, err)
			}
			if fits(frame) {
				return frame
			}
			if frame["type"] == "attention:badge" {
				passed = append(passed, frame["count"])
			}
		}
	}
	// number waits until the last number told is n. Those before it lie between n and the number before.
	dock := 0.0
	number := func(n float64) {
		t.Helper()
		if len(passed) == 0 || passed[len(passed)-1] != n {
			until("the number", func(f chatJSON) bool { return f["type"] == "attention:badge" && f["count"] == n })
		}
		for _, told := range passed {
			if told.(float64) < min(dock, n) || told.(float64) > max(dock, n) {
				t.Errorf("the numbers told between %v and %v: %v", dock, n, passed)
			}
		}
		dock, passed = n, nil
	}
	over := func(ref string) {
		t.Helper()
		until(ref+" is over", func(f chatJSON) bool {
			items, _ := f["items"].([]any)
			return slices.ContainsFunc(items, func(i any) bool { return i.(chatJSON)["id"] == ref && i.(chatJSON)["read"] == true })
		})
	}
	until("auth", func(f chatJSON) bool { return f["type"] == "auth_ok" })

	member, _ := h.m45.IMV2.LookupLocalBot(bot.ID)
	say := func(body string) (contract.Message, error) {
		return h.m45.IMV2.LocalClient().SendMessage(ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), ConversationID: dm.ID, Body: body,
			Actor: contract.Actor{Kind: contract.Bot, ID: member.MemberID, HostID: h.m45.IMV2.LocalOwner().HostID}})
	}
	msg, err := say("The build is **red**")
	if err != nil {
		t.Fatal(err)
	}
	note := until("the message", func(f chatJSON) bool { return f["type"] == "attention" })
	if note["title"] != "Ada" || note["body"] != "The build is red" || note["target"].(chatJSON)["entry_id"] != msg.ID {
		t.Errorf("told %v", note)
	}
	number(1)

	// An older page refuses a list with fields it doesn't know. A new one asks for them.
	list := func(query string) chatJSON {
		res, err := http.Get(server.URL + "/api/pa/channels" + query)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out chatJSON
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		for _, item := range out["items"].([]any) {
			if item.(chatJSON)["channelId"] == dm.ID {
				return item.(chatJSON)
			}
		}
		t.Fatalf("the conversation isn't listed: %v", out)
		return nil
	}
	old, now := list(""), list("?notifications=1")
	for _, field := range []string{"badge", "threadBadge", "notificationLevel", "notificationDefault"} {
		if _, there := old[field]; there {
			t.Errorf("an older page gets %q", field)
		}
		if _, there := now[field]; !there {
			t.Errorf("a new page doesn't get %q", field)
		}
	}
	if now["badge"] != float64(1) {
		t.Errorf("the row says %v", now["badge"])
	}

	if _, err := h.m45.IMV2Bridge.AckRead(ctx, dm.ID, "1", nil, int(msg.Seq)); err != nil {
		t.Fatal(err)
	}
	over(ws.MessageRefID(dm.ID, ""))
	number(0)

	// The bot's turn for a message in the IM is quiet: its end is no news, its answer is.
	attention := func(f chatJSON) bool { return f["type"] == "attention" }
	if _, err := h.m45.IMV2.LocalClient().SendMessage(ctx, contract.SendMessageCmd{ClientMsgID: uuid.NewString(), ConversationID: dm.ID, Body: "Which build?", Actor: h.m45.IMV2.LocalOwner()}); err != nil {
		t.Fatal(err)
	}
	answer := until("the bot's answer", attention)
	if answer["kind"] != "message" || answer["title"] != "Ada" || answer["event"] != "direct_message" {
		t.Errorf("told %v", answer)
	}
	h.eventually("the turn's end", func() bool { return h.str(`SELECT status FROM sessions WHERE id = ?`, bot.SessionID) == "done" })
	if _, err := h.m45.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Look around by yourself", QuietCompletion: true}); err != nil {
		t.Fatal(err)
	}
	h.eventually("the quiet turn", func() bool {
		return slices.ContainsFunc(h.messages("claude", bot.SessionID), func(m stubMessage) bool { return strings.Contains(m.Text, "Look around by yourself") })
	})
	h.eventually("the quiet turn's end", func() bool { return h.str(`SELECT status FROM sessions WHERE id = ?`, bot.SessionID) == "done" })
	if msg, err = say("After that"); err != nil {
		t.Fatal(err)
	}
	if next := until("the message after it", attention); next["body"] != "After that" {
		t.Errorf("a turn of the bot by itself is told: %v", next)
	}
	number(2)
	if _, err := h.m45.IMV2Bridge.AckRead(ctx, dm.ID, "1", nil, int(msg.Seq)); err != nil {
		t.Fatal(err)
	}
	over(ws.MessageRefID(dm.ID, ""))
	number(0)

	// Pages read their rows again when a setting changes on any device.
	rows, stop := h.bus.Subscribe("im:changed", 64)
	h.bus.Publish(bus.Event{Topic: "settings:notifications"})
	h.eventually("the rows", func() bool {
		select {
		case ev := <-rows:
			changed, _ := ev.Payload.(im.WSChangedEvent)
			return changed.Scope == "conversations" && changed.ConversationID == ""
		default:
			return false
		}
	})
	stop()

	// Two sessions ended; one is archived, then the other deleted, without having been read. The Host
	// takes back what it knew as unread, and it looks for that before every number it tells: a session
	// is known for certain once another number has followed its own.
	ws1 := "ws-1"
	var ended []string
	for range 2 {
		s, err := h.m2.Sessions.CreateSession(ctx, session.CreateSessionInput{WorkspaceID: &ws1, Executor: "claude"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := h.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done', unread = 1 WHERE id = ?`, s.ID); err != nil {
			t.Fatal(err)
		}
		h.bus.Publish(busSession("session:updated", s.ID))
		ended = append(ended, s.ID)
		number(float64(len(ended)))
	}
	for i, end := range []func(string) error{
		func(id string) error { _, err := h.m2.Sessions.ArchiveSession(ctx, id, true, 0); return err },
		func(id string) error { return h.m2.Sessions.DeleteSession(ctx, id, nil) },
	} {
		if err := end(ended[i]); err != nil {
			t.Fatal(err)
		}
		over(ws.SessionRefID(ended[i]))
		number(float64(1 - i))

		items, inbox := h.m45.attention.lookup(ctx, h.m45.IMV2, []ws.AttentionInboxRef{
			{ID: ws.SessionRefID(ended[i]), Generation: 1}, {ID: "approval:1", Generation: 1}, {ID: ws.MessageRefID(dm.ID, ""), Generation: int(msg.Seq)}})
		if len(items) != 2 || !items[0].Read || !items[1].Read || len(inbox) != 1 || inbox[0].ID != "approval:1" {
			t.Errorf("a desktop that was away hears %+v, and the inbox is asked for %+v", items, inbox)
		}
	}
}

func busSession(topic, id string) bus.Event { return bus.Event{Topic: topic, SessionID: id} }
