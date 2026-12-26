package slackbridge

import (
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const privateInfo = `{"ok":true,"channel":{"id":"C_ROOM","is_private":true,"is_shared":false,"is_ext_shared":false,"is_org_shared":false,"is_archived":false}}`
const exactPair = `{"ok":true,"members":["U_OWNER","U_APP"],"response_metadata":{"next_cursor":""}}`

func soloManager(t *testing.T, handler http.HandlerFunc) *Manager {
	t.Helper()
	m := fakeManager(t, handler)
	m.cfg.OwnerSlackUserID = "U_OWNER"
	m.botAppsByBotID["one"] = &botAppRuntime{
		cfg:    BotAppConfig{BotID: "one", SlackBotUserID: "U_APP"},
		client: NewSlackClient(m.apiBaseURL, "fixture-bot", "", "", m.httpClient),
	}
	m.rebuildBotAppIndexesLocked()
	return m
}

func TestVerifySoloOwnerPrivateChannel(t *testing.T) {
	info := func(field string) string {
		return strings.Replace(privateInfo, `"`+field+`":false`, `"`+field+`":true`, 1)
	}
	const first = `{"ok":true,"members":["U_APP"],"response_metadata":{"next_cursor":"a+/="}}`
	const last = `{"ok":true,"members":["U_OWNER"],"response_metadata":{"next_cursor":""}}`
	const extra = `{"ok":true,"members":["U_OWNER","U_APP","U_OTHER"],"response_metadata":{"next_cursor":"another"}}`
	const scope = `{"ok":false,"error":"missing_scope"}`
	tests := []struct {
		name  string
		info  string
		pages []string
		want  bool
	}{
		{"exact pair", privateInfo, []string{exactPair}, true},
		{"two pages", privateInfo, []string{first, last}, true},
		{"public", strings.Replace(privateInfo, "private\":true", "private\":false", 1), nil, false},
		{"shared", info("is_shared"), nil, false},
		{"externally shared", info("is_ext_shared"), nil, false},
		{"org shared", info("is_org_shared"), nil, false},
		{"archived", info("is_archived"), nil, false},
		{"unknown flag", strings.Replace(privateInfo, "is_shared", "another", 1), nil, false},
		{"wrong channel", strings.Replace(privateInfo, "C_ROOM", "C_OTHER", 1), nil, false},
		{"pending share", strings.Replace(privateInfo, `"id":`, `"is_pending_ext_shared":true,"id":`, 1), nil, false},
		{"silent reader", privateInfo, []string{extra}, false},
		{"second bot", privateInfo, []string{strings.Replace(extra, "U_OTHER", "U_BOT2", 1)}, false},
		{"Slackbot", privateInfo, []string{strings.Replace(extra, "U_OTHER", "USLACKBOT", 1)}, false},
		{"third on next page", privateInfo, []string{strings.Replace(exactPair, `cursor":""`, `cursor":"a+/="`, 1), last}, false},
		{"missing bot", privateInfo, []string{last}, false},
		{"missing owner", privateInfo, []string{strings.Replace(last, "U_OWNER", "U_APP", 1)}, false},
		{"unknown member", privateInfo, []string{strings.Replace(exactPair, "U_APP", "U_OTHER", 1)}, false},
		{"duplicate", privateInfo, []string{strings.Replace(exactPair, "U_APP", "U_OWNER", 1)}, false},
		{"no cursor", privateInfo, []string{strings.Replace(exactPair, "next_cursor", "missing", 1)}, false},
		{"ambiguous cursor", privateInfo, []string{strings.Replace(exactPair, `cursor":""`, `cursor":" "`, 1)}, false},
		{"contradictory cursor", privateInfo, []string{strings.Replace(exactPair, `"ok":`, `"has_more":true,"ok":`, 1)}, false},
		{"loop", privateInfo, []string{first, strings.Replace(last, `cursor":""`, `cursor":"a+/="`, 1)}, false},
		{"info missing scope", scope, nil, false},
		{"members missing scope", privateInfo, []string{scope}, false},
		{"partial failure", privateInfo, []string{first, scope}, false},
		{"rate limit", privateInfo, []string{"429"}, false},
		{"broken response", privateInfo, []string{"{"}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var pages atomic.Int32
			m := soloManager(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer fixture-bot" || r.URL.Query().Get("channel") != "C_ROOM" {
					t.Error("wrong app, channel or method")
				}
				switch r.URL.Path {
				case "/api/conversations.info":
					fmt.Fprint(w, tc.info)
				case "/api/conversations.members":
					i := int(pages.Add(1)) - 1
					if i >= len(tc.pages) {
						t.Error("unnecessary members request")
						w.WriteHeader(500)
						return
					}
					cursor := r.URL.Query().Get("cursor")
					if (i == 0 && cursor != "") || (i > 0 && cursor != "a+/=") {
						t.Errorf("cursor %q", cursor)
					}
					if tc.pages[i] == "429" {
						w.WriteHeader(http.StatusTooManyRequests)
						return
					}
					fmt.Fprint(w, tc.pages[i])
				default:
					t.Error("unexpected endpoint")
				}
			})
			got, err := m.VerifySoloOwnerPrivateChannel(t.Context(), "C_ROOM", "one", 0)
			if got != tc.want || (got && err != nil) || int(pages.Load()) != len(tc.pages) {
				t.Fatalf("allowed=%t, err=%v, pages=%d", got, err, pages.Load())
			}
		})
	}
}

func TestSoloMissingIdentity(t *testing.T) {
	m := soloManager(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected request") })
	for _, pair := range [][2]string{{"", "U_APP"}, {"U_OWNER", ""}, {"U_OWNER", "U_OWNER"}, {"U_OWNER", "B_APP"}} {
		m.cfg.OwnerSlackUserID = pair[0]
		m.botAppsByBotID["one"].cfg.SlackBotUserID = pair[1]
		if ok, _ := m.VerifySoloOwnerPrivateChannel(t.Context(), "C_ROOM", "one", time.Minute); ok {
			t.Fatalf("accepted %q", pair)
		}
	}
}

func TestSoloCacheAndFreshCheck(t *testing.T) {
	var calls atomic.Int32
	var deny, fail, join atomic.Bool
	var m *Manager
	m = soloManager(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/conversations.info" {
			calls.Add(1)
			if fail.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			fmt.Fprint(w, privateInfo)
			return
		}
		if join.Load() {
			m.HandleSlackEvent(r.Context(), SlackEvent{Type: "member_joined_channel", Channel: "C_ROOM", User: "U_READER"})
		}
		if deny.Load() {
			fmt.Fprint(w, strings.Replace(exactPair, "U_APP", "U_OTHER", 1))
			return
		}
		fmt.Fprint(w, exactPair)
	})
	clock := newTestClock()
	clock.use(m)
	check := func(maxAge time.Duration, want bool, n int32) {
		t.Helper()
		got, err := m.VerifySoloOwnerPrivateChannel(t.Context(), "C_ROOM", "one", maxAge)
		if got != want || calls.Load() != n || (got && err != nil) {
			t.Fatalf("allowed=%t err=%v calls=%d, want %t/%d", got, err, calls.Load(), want, n)
		}
	}
	check(time.Hour, true, 1)
	deny.Store(true)
	check(time.Hour, true, 1)
	check(0, false, 2)
	check(time.Hour, false, 3)
	deny.Store(false)
	check(time.Hour, false, 3)
	clock.advance(15 * time.Second)
	check(time.Hour, true, 4)
	fail.Store(true)
	check(0, false, 5)
	check(time.Hour, false, 6)
	fail.Store(false)
	check(time.Hour, true, 7)
	m.HandleSlackEvent(t.Context(), SlackEvent{Type: "member_left_channel", Channel: "C_ROOM"})
	join.Store(true)
	check(time.Hour, false, 8)
}
