package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	cfgPath    = "/api/slack-bridge/config-token"
	oldAccess  = "xoxe.xoxp-oldAccess"
	oldRefresh = "xoxe-1-oldRefresh"
	newAccess  = "xoxe.xoxp-newAccess"
	newRefresh = "xoxe-1-newRefresh"
	appSecret  = "xapp-1-A111111-private"
	botSecret  = "xoxb-private"
)

func assertNoSecrets(t *testing.T, raw string) {
	t.Helper()
	for _, s := range []string{oldAccess, oldRefresh, newAccess, newRefresh, appSecret, botSecret, "discard-this", "oldRefresh", "newAccess"} {
		if strings.Contains(raw, s) {
			t.Fatal("Slack credential disclosed")
		}
	}
}

func TestConfigurationRotationUnderContention(t *testing.T) {
	for _, mode := range []string{"window", "expired", "rejected"} {
		t.Run(mode, func(t *testing.T) {
			var rotates, rejects atomic.Int32
			now := time.Now().Unix()
			m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.RawQuery != "" {
					t.Error("wrong Slack request")
				}
				if r.URL.Path == "/api/tooling.tokens.rotate" {
					if rotates.Add(1) > 1 || r.PostFormValue("refresh_token") != oldRefresh || r.Header.Get("Authorization") != "" {
						t.Error("unexpected refresh")
					}
					fmt.Fprintf(w, `{"ok":true,"token":%q,"refresh_token":%q,"team_id":"T_ACME","exp":%d}`, newAccess, newRefresh, now+43200)
					return
				}
				if r.URL.Path != "/api/apps.manifest.validate" {
					t.Error("unexpected Slack method")
				}
				if r.Header.Get("Authorization") == "Bearer "+oldAccess {
					rejects.Add(1)
					fmt.Fprint(w, `{"ok":false,"error":"token_expired"}`)
					return
				}
				if r.Header.Get("Authorization") != "Bearer "+newAccess {
					t.Error("stale configuration token")
				}
				fmt.Fprint(w, `{"ok":true}`)
			})
			mux := http.NewServeMux()
			m.RegisterRoutes(mux)
			expires := map[string]int64{"window": now + 300, "expired": now - 5, "rejected": now + 7200}[mode]
			rec := doSlackAPIReq(t, mux, "PUT", cfgPath, appTokens{Configuration: oldAccess, Refresh: oldRefresh, ExpiresAt: expires})
			if rec.Code != 200 {
				t.Fatal("save failed")
			}
			assertNoSecrets(t, rec.Body.String())
			var wg sync.WaitGroup
			for range 12 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					rec := doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/validate", map[string]string{"botId": "one"})
					if rec.Code != 200 {
						t.Error("validation failed")
					}
				}()
			}
			wg.Wait()
			if rotates.Load() != 1 || rejects.Load() != map[string]int32{"rejected": 1}[mode] {
				t.Fatal("incorrect refresh or retry count")
			}
			bundle, err := m.secrets.Load()
			if err != nil || bundle.ConfigurationToken != newAccess || bundle.RefreshToken != newRefresh || bundle.ConfigExpiresAt != now+43200 || bundle.ConfigRotatedAt < now || bundle.ConfigTeamID != "T_ACME" {
				t.Fatal("rotated pair not committed")
			}
			rec = doSlackAPIReq(t, mux, "GET", cfgPath+"/status", nil)
			var meta map[string]any
			if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(rec.Body.Bytes(), &meta) != nil || len(meta) != 4 || meta["configured"] != true || meta["team_id"] != "T_ACME" || meta["expires_at"] != float64(now+43200) || meta["last_rotated_at"] != float64(bundle.ConfigRotatedAt) {
				t.Fatal("unexpected config status")
			}
			assertNoSecrets(t, rec.Body.String())
			rec = doSlackAPIReq(t, mux, "DELETE", cfgPath, nil)
			if rec.Code != 200 || m.configStatus() != (configStatus{}) {
				t.Fatal("delete did not clear metadata")
			}
			after, err := m.secrets.Load()
			if err != nil || after.ConfigurationToken != "" || after.RefreshToken != "" {
				t.Fatal("delete did not remove credentials")
			}
		})
	}
}

func TestRotationAndManifestErrorsArePrivate(t *testing.T) {
	var logs bytes.Buffer
	var calls atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			fmt.Fprintf(w, `{"ok":true,"token":%q}`, newAccess)
		case 2:
			fmt.Fprintf(w, `{"ok":true,"token":%q,"refresh_token":%q}`, newAccess, newRefresh)
		default:
			fmt.Fprintf(w, `{"ok":false,"error":"%s %s %s %s"}`, newAccess, newRefresh, appSecret, botSecret)
		}
	})
	m.logger = slog.New(slog.NewTextHandler(&logs, nil))
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	doSlackAPIReq(t, mux, "PUT", cfgPath, appTokens{Configuration: oldAccess, Refresh: oldRefresh})
	res := doSlackAPIReq(t, mux, "POST", cfgPath+"/rotate", nil)
	if res.Code != 502 {
		t.Fatal("accepted incomplete rotation")
	}
	bundle, err := m.secrets.Load()
	if err != nil || bundle.ConfigurationToken != oldAccess || bundle.RefreshToken != oldRefresh {
		t.Fatal("partial replacement")
	}
	res = doSlackAPIReq(t, mux, "POST", cfgPath+"/rotate", nil)
	if res.Code != 200 || !m.configStatus().Configured {
		t.Fatal("explicit rotate failed")
	}
	assertNoSecrets(t, res.Body.String())
	res = doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/create", map[string]string{"botId": "one"})
	if res.Code != 502 || calls.Load() != 3 {
		t.Fatal("write attempted after validation failure")
	}
	assertNoSecrets(t, res.Body.String())
	m.logger.Warn("test", "error", SanitizeError(&SlackAPIError{Code: strings.Join([]string{newAccess, newRefresh, appSecret, botSecret}, " ")}))
	assertNoSecrets(t, logs.String())
}

func TestManifestAuditAndNonDestructiveRepair(t *testing.T) {
	var validated, updated atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/apps.manifest.export":
			fmt.Fprint(w, `{"ok":true,"manifest":{"display_information":{"name":"Existing"},"features":{"bot_user":{"display_name":"existing"},"app_home":{"messages_tab_enabled":true,"messages_tab_read_only_enabled":true}},"oauth_config":{"redirect_urls":["https://example.org"],"scopes":{"bot":["files:read","extra:read"],"user":["chat:write"]}},"settings":{"event_subscriptions":{"bot_events":["message.im","extra_event"]},"socket_mode_enabled":false}}}`)
		case "/api/apps.manifest.validate", "/api/apps.manifest.update":
			manifest := r.PostFormValue("manifest")
			var got SlackAppManifest
			want, _ := GenerateBotManifest(LocalBotInfo{ID: "one"})
			if json.Unmarshal([]byte(manifest), &got) != nil || auditManifest(want.Manifest, got).NeedsUpdate || got.DisplayInformation.Name != "Existing" || got.Features.BotUser.DisplayName != "existing" || !strings.Contains(manifest, "extra:read") || !strings.Contains(manifest, "extra_event") || !strings.Contains(manifest, "https://example.org") || len(got.OAuthConfig.Scopes.User) != 1 {
				t.Error("repair lost unrelated fields or required settings")
			}
			if strings.HasSuffix(r.URL.Path, "validate") {
				validated.Add(1)
			} else if updated.Add(1) != validated.Load() {
				t.Error("missing validation")
			}
			fmt.Fprint(w, `{"ok":true,"credentials":{"client_secret":"discard-this"}}`)
		default:
			t.Error("unexpected method")
		}
		if r.PostFormValue("app_id") != "A111111" {
			t.Error("app ID mismatch")
		}
	})
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	doSlackAPIReq(t, mux, "PUT", cfgPath, appTokens{Configuration: oldAccess, Refresh: oldRefresh})
	body := map[string]string{"botId": "one", "appId": "A111111"}
	res := doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/audit", body)
	var report AppReport
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &report) != nil || report.Diff == nil {
		t.Fatal("missing audit")
	}
	diff := report.Diff
	if !diff.NeedsUpdate || diff.SocketMode || !diff.ReadOnly || !diff.Messages || len(diff.MissingScopes) != 15 || len(diff.MissingEvents) != 13 || updated.Load() != 0 {
		t.Fatal("incorrect diff or audit mutated app")
	}
	res = doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/apps/update", body)
	if res.Code != 200 || updated.Load() != 1 || !strings.Contains(res.Body.String(), "https://api.slack.com/apps/A111111/oauth") {
		t.Fatal("failed update")
	}
	assertNoSecrets(t, res.Body.String())
}

func TestConfigureBotHotStartAndReverify(t *testing.T) {
	socket := newMockSlackServer(t)
	var opens atomic.Int32
	var reject atomic.Bool
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth.test":
			if reject.Load() {
				fmt.Fprintf(w, `{"ok":false,"error":%q}`, botSecret)
				return
			}
			if r.Header.Get("Authorization") != "Bearer "+botSecret {
				t.Error("unexpected auth.test token")
			}
			fmt.Fprint(w, `{"ok":true,"user_id":"U_TEST","team_id":"T_ACME","bot_id":"B_TEST"}`)
		case "/api/apps.connections.open":
			if r.Header.Get("Authorization") != "Bearer "+appSecret {
				t.Error("wrong app token")
			}
			opens.Add(1)
			fmt.Fprintf(w, `{"ok":true,"url":%q}`, socket.wsURL)
		case "/api/bots.info":
			fmt.Fprint(w, `{"ok":true,"bot":{"app_id":"A111111"}}`)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_ONE","name":"shared"}]}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[]}`)
		default:
			fmt.Fprint(w, `{"ok":true,"messages":[],"members":[]}`)
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m.Start(ctx)
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	req := ConfigureRequest{BotID: "one", AppID: "A111111", AppToken: appSecret, BotToken: botSecret, ChannelIDs: []string{"C_ONE"}}
	call := func(status int) {
		t.Helper()
		res := doSlackAPIReq(t, mux, "POST", "/api/slack-bridge/onboarding/configure", req)
		if res.Code != status {
			t.Fatalf("unexpected configure status: %d", res.Code)
		}
		assertNoSecrets(t, res.Body.String())
		if status != 200 {
			return
		}
		var report BotReport
		if json.Unmarshal(res.Body.Bytes(), &report) != nil || !report.OK || !report.Connected || report.BotUserID != "U_TEST" || report.TeamID != "T_ACME" || len(report.BoundChannels) != 1 || report.BoundChannels[0] != "C_ONE" {
			t.Fatal("incorrect connection report")
		}
	}
	call(400)
	req.EnableBridge = true
	req.BotToken = "wrong"
	call(400)
	req.BotToken = botSecret
	reject.Store(true)
	call(502)
	reject.Store(false)
	req.ChannelIDs = []string{"C_NOT_JOINED"}
	call(400)
	if b, err := m.secrets.Load(); err != nil || len(b.Bots) != 0 {
		t.Fatal("unverified pair persisted")
	}
	req.ChannelIDs = []string{"C_ONE"}
	call(200)
	b, err := m.secrets.Load()
	if err != nil || b.Bots["one"].BotToken != botSecret || b.Bots["one"].AppToken != appSecret || m.secrets.Backend() != "vault" {
		t.Fatal("missing vault binding")
	}
	if _, ok, err := m.store.GianConvForSlack("C_ONE"); err != nil || !ok {
		t.Fatal("channel not mapped")
	}
	before := opens.Load()
	req.AppToken, req.BotToken = "", ""
	call(200)
	if opens.Load() < before+2 {
		t.Fatal("expected socket check and live restart")
	}
	assertNoSecrets(t, doSlackAPIReq(t, mux, "GET", "/api/slack-bridge/status", nil).Body.String())
	dir := filepath.Dir(m.secrets.sealedPath)
	dbFiles, err := filepath.Glob(filepath.Join(filepath.Dir(dir), "slack-bridge.db*"))
	if err != nil || len(dbFiles) == 0 {
		t.Fatal("expected bridge database")
	}
	for _, path := range dbFiles {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		assertNoSecrets(t, string(raw))
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if file.IsDir() {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, file.Name()))
		if err != nil {
			t.Fatal(err)
		}
		assertNoSecrets(t, string(raw))
	}
}

func TestThreeTierPlaybook(t *testing.T) {
	m := fakeManager(t, func(http.ResponseWriter, *http.Request) { t.Error("prompt caused a Slack call") })
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	path := "/api/slack-bridge/onboarding/prompt?bot_id=one"
	get := func(s string) string {
		res := doSlackAPIReq(t, mux, "GET", path+s, nil)
		var out struct{ Prompt string }
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &out) != nil {
			t.Fatal("missing prompt")
		}
		return out.Prompt
	}
	if p := get(""); !strings.Contains(p, "slack.app.create") || !strings.Contains(p, "config_token_configured=false") || !strings.Contains(p, "{app_id}/general") {
		t.Fatal("new app or setup instructions missing")
	}
	doSlackAPIReq(t, mux, "PUT", cfgPath, appTokens{Configuration: oldAccess, Refresh: oldRefresh})
	p := get("&app_id=A111111")
	if p != get("&app_id=A111111") || strings.Count(p, "https://") != 2 {
		t.Fatal("nondeterministic or extraneous links")
	}
	for _, s := range []string{"Fixture Bot", "config_token_configured=true", "Tier 1:", "Tier 2:", "Tier 3:", "slack.app.audit", "slack.app.update", "connections:write", "Install or enable Browser Use", "automatically resume Tier 1", "https://api.slack.com/apps/A111111/general", "https://api.slack.com/apps/A111111/oauth", "slack.bot.configure", "self-test", "never chat"} {
		if !strings.Contains(p, s) {
			t.Errorf("missing %q", s)
		}
	}
	assertNoSecrets(t, p)
	if res := doSlackAPIReq(t, mux, "GET", path+"&app_id=A123%2Fevil", nil); res.Code != 400 {
		t.Fatal("invalid link accepted")
	}
}
