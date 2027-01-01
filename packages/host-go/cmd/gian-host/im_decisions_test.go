package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/gorilla/websocket"
)

type chatJSON = map[string]any

func TestHostIMDecisions(t *testing.T) {
	for _, scenario := range []string{"ask", "worker", "bot", "group", "text"} {
		t.Run(scenario, func(t *testing.T) {
			standalone := scenario == "text"
			isAsk := scenario == "ask" || scenario == "group" || standalone
			h := newWorkerHost(t)
			ctx := context.Background()
			bot := h.assistant("Ada")
			h.eventually("local member", func() bool { _, ok := h.m45.IMV2.LookupLocalBot(bot.ID); return ok })
			if err := h.m45.IMV2Bridge.EnsureBotDM(ctx, bot.ID); err != nil {
				t.Fatal(err)
			}
			var channel string
			h.eventually("joined DM", func() bool {
				for _, r := range h.m45.IMV2Bridge.OwnerRooms(ctx) {
					if r.DM && len(r.BotIDs) > 0 && r.BotIDs[0] == bot.ID {
						channel = r.ID
						return true
					}
				}
				return false
			})
			dm := channel
			if scenario == "group" {
				room, err := h.m45.IMV2Bridge.CreateChannel(ctx, "Release", []string{bot.ID})
				if err != nil {
					t.Fatal(err)
				}
				channel = room["channelId"].(string)
			}
			mux := http.NewServeMux()
			h.m45.RegisterExtraRoutes(mux)
			mux.Handle("/ws", h.hub)
			server := httptest.NewServer(mux)
			defer server.Close()
			ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/ws", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer ws.Close()
			if err := ws.WriteJSON(chatJSON{"type": "auth", "token": "dev-token"}); err != nil {
				t.Fatal(err)
			}
			var auth chatJSON
			if err := ws.ReadJSON(&auth); err != nil || auth["type"] != "auth_ok" {
				t.Fatalf("socket auth: %v %v", auth, err)
			}
			request := func(path string, body chatJSON, status int) chatJSON {
				t.Helper()
				method := "GET"
				if body != nil {
					method = "POST"
					if path == "followed-threads" {
						method = "PUT"
					}
				}
				data, _ := json.Marshal(body)
				req, err := http.NewRequest(method, server.URL+"/api/pa/"+path, bytes.NewReader(data))
				if err != nil {
					t.Fatal(err)
				}
				res, err := server.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				var out chatJSON
				if err := json.NewDecoder(res.Body).Decode(&out); err != nil || res.StatusCode != status || (status == 409 && out["error"] == "") {
					t.Fatalf("%s: %d %+v, %v", path, res.StatusCode, out, err)
				}
				if os.Getenv("GIAN_TEST_CHAT_WIRE") == "1" {
					wire, _ := json.Marshal([]any{scenario, path, body, status, out})
					fmt.Printf("CHAT_WIRE %s\n", wire)
				}
				return out
			}
			get := func(path string) chatJSON { return request(path, nil, 200) }
			base := "channels/" + channel
			botPath := "bots/" + bot.ID
			unreadMessages := func() (n int) {
				for _, c := range h.m45.IMV2.UnreadForOwner(ctx) {
					n += c.Count()
				}
				return n
			}
			count := func(want float64) {
				t.Helper()
				directory := get("channels")["items"].([]any)
				var needs any
				for _, v := range directory {
					row := v.(chatJSON)
					if scenario == "group" && row["channelId"] == dm && row["needsYou"] != float64(0) {
						t.Fatal("group question leaked into DM")
					}
					if row["channelId"] == channel {
						needs = row["needsYou"]
					}
				}
				open := get("bots")["bots"].([]any)[0].(chatJSON)["openAsks"]
				activity := get(botPath + "/activity")["counts"].(chatJSON)["needsYou"]
				if needs != want || open != want || activity != want {
					t.Fatalf("needsYou=%v openAsks=%v activity=%v want %v", needs, open, activity, want)
				}
				// The number on the Dock has the bot once, however much it asks, and nothing of its own unread words.
				waiting := 0
				if want > 0 {
					waiting = 1
				}
				unread := unreadMessages()
				got, err := h.db.MessagesBadgeCount(ctx)
				// The bot's reply may come in meanwhile, and nobody reads it here: the number belongs to
				// what was unread before it only if that is still so after it.
				for after := unreadMessages(); after != unread; after = unreadMessages() {
					unread = after
					got, err = h.db.MessagesBadgeCount(ctx)
				}
				if err != nil || got != waiting+unread {
					t.Fatalf("the Dock says %d, %v; want %d waiting and %d unread", got, err, waiting, unread)
				}
			}
			changes := func() {
				t.Helper()
				got := map[string]bool{}
				_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
				for !got["attention"] || !got["tasks"] || !got["messages"] {
					var frame chatJSON
					if err := ws.ReadJSON(&frame); err != nil {
						t.Fatalf("channels.changed: %v, got %v", err, got)
					}
					if frame["type"] != "channels.changed" || frame["channelId"] != channel {
						continue
					}
					reason := frame["reason"].(string)
					if os.Getenv("GIAN_TEST_CHAT_WIRE") == "1" && !got[reason] {
						wire, _ := json.Marshal([]any{scenario, "ws", nil, 200, frame})
						fmt.Printf("CHAT_WIRE %s\n", wire)
					}
					got[reason] = true
				}
			}
			text := "Start the job"
			if scenario == "bot" {
				text = "STUB-ASK-FIELDS"
			}
			var trigger string
			if !standalone {
				post := request(base+"/messages", chatJSON{"clientKey": "im-test", "text": text, "action": "post", "mentionedBotIds": []string{bot.ID}}, 200)
				trigger = post["entryId"].(string)
				h.eventually("the actual triggering turn", func() bool {
					return h.str("SELECT trigger_msg_id FROM turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1", bot.SessionID) == trigger
				})
			}
			var job pa.Job
			var worker pa.DelegateResult
			if standalone {
				ask, err := h.m45.PA.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "Which destination?"})
				if err != nil {
					t.Fatal(err)
				}
				trigger = ask.AskID
			} else if scenario == "bot" {
				h.eventually("bot approval", func() bool { return h.str("SELECT status FROM proxy_interactions") == "pending" })
				if created := h.str("SELECT created_at FROM proxy_interactions"); !strings.Contains(created, ".") {
					t.Errorf("approval needs subsecond precision to order it with asks: %q", created)
				}
				// The session is pending but its turn is still running. Tool reads
				// must fail closed; the owner's memory browser is not that turn.
				if _, err := h.m45.PA.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 100); !errors.Is(err, pa.ErrPermissionDenied) {
					t.Fatalf("PA tool read during approval: %v", err)
				}
				memory := botPath + "/memory"
				files := get(memory)["files"].([]any)
				if len(files) == 0 || files[0].(chatJSON)["path"] != "MEMORY.md" {
					t.Fatalf("missing core memory during approval: %v", files)
				}
				if preview := get(memory + "/file?path=MEMORY.md"); preview["content"] != "# Memory\n\n" {
					t.Fatalf("unexpected memory preview: %v", preview)
				}
				request(memory+"/file?path=../other.md", nil, 400)
				request("bots/missing/memory/file?path=MEMORY.md", nil, 404)
			} else {
				h.eventually("idle assistant", func() bool {
					return h.str("SELECT status FROM turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1", bot.SessionID) == "completed"
				})
				job, err = h.m45.PA.OpenWorkWithOrigin(ctx, bot.ID, "Release", "Ship it", nil)
				if err != nil {
					t.Fatal(err)
				}
				spec := "STUB-HOLD"
				if scenario == "worker" {
					h.agentStops("claude")
					spec = "STUB-ASK"
				}
				worker, err = h.m45.PA.Delegate(ctx, bot.ID, pa.DelegateRequest{JobID: job.ID, RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"}, Title: "Builder", Spec: spec, Reason: "test"})
				if err != nil {
					t.Fatal(err)
				}
				if isAsk {
					if _, err := h.m45.PA.AskOwner(ctx, bot.ID, pa.AskRequest{JobID: job.ID, Question: "Ready?", Options: []string{"Ship now", "Wait"}}); err != nil {
						t.Fatal(err)
					}
				} else {
					h.eventually("the owner's copy", func() bool { return h.str("SELECT status FROM inbox_items WHERE id LIKE 'approval:%'") == "pending" })
				}
			}
			changes()
			count(1)
			cardIn := func(page chatJSON) chatJSON {
				t.Helper()
				rows := page["items"].([]any)
				if standalone && page["root"] != nil {
					rows = []any{page["root"]}
				}
				for _, v := range rows {
					row := v.(chatJSON)
					if card, ok := row["decision"].(chatJSON); ok {
						target := card["target"].(chatJSON)
						if target["entryId"] != row["id"] || target["rootId"] != trigger || target["channelId"] != channel || target["epoch"] != page["epoch"] {
							t.Fatalf("incorrect target: %v trigger=%s", target, trigger)
						}
						return card
					}
				}
				t.Fatalf("missing decision in %v", page)
				return nil
			}
			card := cardIn(get(base + "/history"))
			if !reflect.DeepEqual(card, cardIn(get(base+"/threads/"+trigger))) {
				t.Fatal("thread and history disagree")
			}
			if !standalone {
				first := get(base + "/history?at=0&limit=1")["items"].([]any)[0].(chatJSON)
				if first["id"] != trigger {
					t.Fatalf("wrong timestamp anchor: %v", first)
				}
			}
			request(base+"/history?at=bad", nil, 400)
			if job.ID != "" {
				tasks := get(botPath + "/tasks")["items"].([]any)
				task := get(botPath + "/tasks/" + job.ID + "/projection")
				if len(tasks) != 1 || !reflect.DeepEqual(tasks[0], task) || !reflect.DeepEqual(card, task["ownerDecision"]) || task["origin"].(chatJSON)["triggerId"] != trigger || task["workers"].([]any)[0].(chatJSON)["sessionId"] != worker.SessionID {
					t.Fatalf("wrong projection: %v", task)
				}
			}
			id := card["occurrenceId"].(string)
			followed := func(want bool) {
				t.Helper()
				seen := 0
				for _, raw := range get("followed-threads")["items"].([]any) {
					row := raw.(chatJSON)
					root := row["root"].(chatJSON)
					if row["channelId"] == channel && root["id"] == trigger {
						seen++
						summary := root["summary"].(chatJSON)
						if standalone && (summary["replyCount"] != float64(0) || !strings.Contains(root["text"].(string), "Which destination?")) {
							t.Fatalf("incorrect question root: %v", root)
						}
						if !standalone && summary["replyCount"].(float64) < 1 {
							t.Fatalf("missing question reply: %v", root)
						}
					}
				}
				if (seen == 1) != want || seen > 1 {
					t.Fatalf("followed thread count = %d, want followed=%v", seen, want)
				}
			}
			followed(true)
			options := card["response"].(chatJSON)["choices"].([]any)
			if len(options) == 0 {
				t.Fatalf("no inline answer: %v", card)
			}
			option := options[0].(chatJSON)["optionId"]
			if standalone {
				fields := card["response"].(chatJSON)["inputs"].([]any)
				if len(options) != 1 || options[0].(chatJSON)["kind"] != "native" || option != id+"/answer" ||
					len(fields) != 1 || !reflect.DeepEqual(fields[0], chatJSON{"id": "answer", "type": "multiline_text", "label": "Answer", "required": true}) {
					t.Fatalf("wrong free-text control: %v", card)
				}
			} else if (isAsk && option != id+"/0") || (!isAsk && option != "allow") {
				t.Fatalf("wrong choices: %v", options)
			}
			path := "decisions/" + id + "/answer"
			params := chatJSON{"occurrenceId": id, "target": card["target"], "optionId": option, "inputs": chatJSON{}}
			body := chatJSON{"idempotency_key": "answer-1", "params": params}
			params["inputs"] = chatJSON{"unknown": true}
			request(path, body, 400)
			params["inputs"] = chatJSON{}
			answer := "Ship now"
			if standalone {
				answer = "North dock\nGate 2"
				for _, inputs := range []chatJSON{{}, {"answer": true}, {"answer": "  "}, {"answer": ""}} {
					params["inputs"] = inputs
					request(path, body, 400)
				}
				params["inputs"] = chatJSON{"answer": answer}
			}
			if scenario == "bot" {
				request(path, body, 400)
				params["inputs"] = chatJSON{"dryRun": true}
			}
			target := card["target"].(chatJSON)
			epoch := target["epoch"]
			target["epoch"] = "stale"
			request(path, body, 409)
			target["epoch"] = epoch
			receipt := request(path, body, 200)
			if receipt["answered"] != true || !reflect.DeepEqual(receipt, request(path, body, 200)) {
				t.Fatal("receipt replay mismatch")
			}
			if standalone {
				params["inputs"] = chatJSON{"answer": "Different answer"}
			} else {
				params["optionId"] = options[1].(chatJSON)["optionId"]
			}
			request(path, body, 409)
			body["idempotency_key"] = "answer-2"
			request(path, body, 409)
			changes()
			count(0)
			if scenario == "bot" {
				n := 0
				for _, m := range h.messages("claude", bot.SessionID) {
					if m.Kind == "approval" && m.Text == "allow" {
						n++
					}
				}
				if n != 1 {
					t.Fatalf("agent received %d submitted approvals, want one", n)
				}
			}
			followed(true)
			for _, page := range []chatJSON{get(base + "/history"), get(base + "/threads/" + trigger)} {
				rows := page["items"].([]any)
				if standalone && page["root"] != nil {
					rows = []any{page["root"]}
				}
				found := false
				for _, v := range rows {
					row := v.(chatJSON)
					if row["decision"] != nil {
						t.Fatal("resolved card still active")
					}
					if row["id"] != id {
						continue
					}
					found = true
					text := row["text"].(string)
					if isAsk {
						at := h.str("SELECT answered_at FROM pa_asks WHERE id=?", id)
						if at == "" || !strings.Contains(text, "Answered") || !strings.Contains(text, answer) || !strings.Contains(text, at) {
							t.Fatalf("missing answer: %v", row)
						}
					} else if !strings.Contains(text, "Resolved") || strings.Contains(text, "dryRun") {
						t.Fatalf("invalid approval resolution: %v", row)
					}
				}
				if !found {
					t.Fatalf("resolved message disappeared: %v", page)
				}
			}
			if scenario == "ask" {
				seen := map[string]bool{}
				for cursor := ""; ; {
					page := get(base + "/history?limit=1&cursor=" + url.QueryEscape(cursor))
					items := page["items"].([]any)
					if len(items) != 1 {
						t.Fatalf("unexpected history page: %v", page)
					}
					entry := items[0].(chatJSON)["id"].(string)
					if seen[entry] {
						t.Fatalf("duplicate history entry %s", entry)
					}
					seen[entry] = true
					cursor, _ = page["nextCursor"].(string)
					if cursor == "" {
						break
					}
				}
				if !seen[id] || !seen[trigger] {
					t.Fatalf("history lost the question or root: %v", seen)
				}
			}
			request("followed-threads", chatJSON{"idempotency_key": "hide-1", "params": chatJSON{
				"channelId": channel, "epoch": epoch, "rootId": trigger, "following": false,
			}}, 200)
			followed(false)
			if isAsk {
				h.eventually("the assistant to receive the selected label", func() bool {
					for _, m := range h.messages("claude", bot.SessionID) {
						if strings.Contains(m.Text, answer) {
							return true
						}
					}
					return false
				})
			} else if h.str("SELECT action_id FROM proxy_interaction_responses") != "allow" || h.str("SELECT status FROM proxy_interactions") != "resolved" {
				t.Fatal("missing provider acknowledgement")
			}
		})
	}
}
