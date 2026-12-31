package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// testModelList is what the test connector says for one model.
func testModelList(model any, otherwise []proxy.ConfigOption) []proxy.ConfigOption {
	raw := os.Getenv("GIAN_TEST_MODEL_LISTS")
	if raw == "" {
		return otherwise
	}
	var lists map[string][]proxy.ConfigOption
	if err := json.Unmarshal([]byte(raw), &lists); err != nil {
		panic(err)
	}
	name, _ := model.(string)
	return lists[name]
}

// A connector refuses a turn with a level that the model lacks, and the message
// stays unanswered. Such a level is left out. One that the model has is sent
// with the first message, also when the running session's list lacks it.
func TestSavedThinkingLevelThatTheModelLacksIsLeftOut(t *testing.T) {
	choices := func(names ...string) []proxy.ConfigChoice {
		var out []proxy.ConfigChoice
		for _, n := range names {
			out = append(out, proxy.ConfigChoice{Value: n, DisplayName: n})
		}
		return out
	}
	models := proxy.ConfigOption{ID: "model", Role: "model", Binding: "turn", Control: "select", DefaultValue: "neon", Choices: choices("neon", "carbon", "lite")}
	thinking := func(names ...string) proxy.ConfigOption {
		return proxy.ConfigOption{ID: "thinking", Role: "effort", Binding: "turn", Control: "select", Choices: choices(names...)}
	}
	neon, carbon := []proxy.ConfigOption{models, thinking("low", "high", "xhigh")}, []proxy.ConfigOption{models, thinking("low", "high")}
	onOff := []proxy.ConfigOption{models, thinking("on", "off")}
	anyModel := []proxy.ConfigOption{{ID: "model", Binding: "turn", Control: "text"}, thinking("low", "high")}
	lists, err := json.Marshal(map[string][]proxy.ConfigOption{"neon": neon, "carbon": carbon, "lite": {models}, "unknown": carbon})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, executor, model, level string
		offered                      []proxy.ConfigOption // by the running session
		resolve, disabled            string
		want                         any
		asked                        int // for two messages
	}{
		{name: "model lacks the level", executor: "kimi", model: "carbon", level: "xhigh", offered: carbon, asked: 1},
		{name: "model has no levels", executor: "kimi", model: "lite", level: "high", offered: onOff, asked: 1},
		{name: "no model chosen, default lacks the level", executor: "kimi", level: "ultra", offered: neon},
		{name: "chosen model isn't one of the connector's, so it isn't sent", executor: "kimi", model: "kimi-default", level: "medium", offered: onOff},
		{name: "model has the level, the session doesn't offer it", executor: "kimi", model: "neon", level: "xhigh", offered: carbon, want: "xhigh", asked: 1},
		{name: "session offers the level", executor: "kimi", model: "neon", level: "xhigh", offered: neon, want: "xhigh"},
		{name: "list doesn't know the model", executor: "kimi", model: "unknown", level: "xhigh", offered: anyModel, want: "xhigh", asked: 1},
		{name: "connector has no lists for models", executor: "kimi", model: "carbon", level: "xhigh", offered: carbon, disabled: proxy.CapCatalogResolve, want: "xhigh"},
		{name: "list fails", executor: "kimi", model: "neon", level: "xhigh", offered: carbon, resolve: "error", asked: 1},
		{name: "list never comes", executor: "kimi", model: "neon", level: "xhigh", offered: carbon, resolve: "no_answer", asked: 1},
		{name: "Codex always gets its level", executor: "codex", model: "carbon", level: "xhigh", offered: carbon, want: "xhigh"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			record := filepath.Join(t.TempDir(), "asked.jsonl")
			t.Setenv("GIAN_TEST_MODEL_LISTS", string(lists))
			t.Setenv("GIAN_TEST_PROXY_RECORD_CATALOG_RESOLVE", record)
			t.Setenv("GIAN_TEST_CATALOG_RESOLVE", tc.resolve)
			t.Setenv("GIAN_TEST_PROXY_DISABLE_CAPS", tc.disabled)
			mgr, db := newMultiExecutorThinkingTestEnv(t)
			in := CreateSessionInput{Executor: tc.executor, ThinkingEffort: &tc.level}
			if tc.model != "" {
				in.Model = &tc.model
			}
			sess, err := mgr.CreateSession(ctx, in)
			if err != nil {
				t.Fatalf("CreateSession: %v", err)
			}
			mgr.liveMu.Lock()
			mgr.live[sess.ID].turnConfigOptions = tc.offered
			mgr.liveMu.Unlock()
			for n := 1; n <= 2; n++ {
				start := time.Now()
				if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hello"}); err != nil {
					t.Fatalf("message %d: %v", n, err)
				}
				if took := time.Since(start); n == 2 && took >= thinkingLevelCheckTimeout {
					t.Fatalf("the second message waited again: %s", took)
				}
				waitUntil(t, 3*time.Second, func() bool {
					current, getErr := mgr.GetSession(ctx, sess.ID)
					return getErr == nil && current.Status == "done"
				}, "turn completion")
				var raw string
				if err := db.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE session_id = ? AND turn_number = ?`, sess.ID, n).Scan(&raw); err != nil {
					t.Fatal(err)
				}
				var sent map[string]any
				if err := json.Unmarshal([]byte(raw), &sent); err != nil {
					t.Fatal(err)
				}
				got := sent["thinking"]
				if got == nil {
					got = sent["effort"]
				}
				if got != tc.want {
					t.Fatalf("message %d: level sent = %v, want %v (%s)", n, got, tc.want, raw)
				}
			}
			raw, _ := os.ReadFile(record)
			if asked := strings.Count(string(raw), "\n"); asked != tc.asked {
				t.Fatalf("asked %d times for the model's list, want %d", asked, tc.asked)
			}
		})
	}
}
