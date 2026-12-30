package slackbridge

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Exercise the public wire names. Decoding into the host's own types alone
// would miss a change in casing or an omitted false or empty array.
func bridgeJSON(t *testing.T, mux *http.ServeMux, method, path string, body any) map[string]any {
	t.Helper()
	rec := doSlackAPIReq(t, mux, method, "/api/slack-bridge/"+path, body)
	assertNoSecrets(t, rec.Body.String())
	var result map[string]any
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &result) != nil {
		t.Fatalf("%s %s returned %d or invalid JSON", method, path, rec.Code)
	}
	return result
}

func primaryFixture(t *testing.T, change func(*SlackAppManifest), permissions bool) (*Manager, *http.ServeMux, *atomic.Bool) {
	t.Helper()
	template, err := GeneratePrimaryManifest()
	if err != nil {
		t.Fatal(err)
	}
	initial := template.Manifest
	change(&initial)
	var updated, granted atomic.Bool
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/apps.manifest.export":
			app := initial
			if updated.Load() {
				app = template.Manifest
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "manifest": app})
		case "/api/apps.manifest.validate":
			fmt.Fprint(w, `{"ok":true}`)
		case "/api/apps.manifest.update":
			updated.Store(true)
			fmt.Fprintf(w, `{"ok":true,"app_id":"A111111","permissions_updated":%t}`, permissions)
		case "/api/apps.connections.open":
			fmt.Fprint(w, `{"ok":true,"url":"wss://example.invalid"}`)
		case "/api/auth.test":
			scopes := template.Manifest.OAuthConfig.Scopes.Bot
			if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer xoxp-") {
				scopes = template.Manifest.OAuthConfig.Scopes.User
			}
			if !granted.Load() {
				scopes = scopes[:1]
			}
			w.Header().Set("X-OAuth-Scopes", strings.Join(scopes, ", "))
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Errorf("unexpected Slack route %s", r.URL.Path)
		}
	})
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	bridgeJSON(t, mux, "PUT", "config", map[string]string{
		"configurationToken": oldAccess, "refreshToken": oldRefresh, "primaryAppToken": appSecret,
		"primaryBotToken": botSecret, "userToken": "xoxp-fixture", "ownerSlackUserId": "U0EXAMPLE09",
	})
	return m, mux, &granted
}

func TestPrimaryReinstallSurvivesAuditAndRestart(t *testing.T) {
	m, mux, _ := primaryFixture(t, func(app *SlackAppManifest) {
		app.OAuthConfig.Scopes = ManifestScopes{}
	}, false)
	body := map[string]string{"botId": "primary", "appId": "A111111"}
	update := bridgeJSON(t, mux, "POST", "apps/update", body)
	const base = "https://api.slack.com/apps/A111111"
	for key, want := range map[string]any{
		"appId": "A111111", "ok": true, "status": "install_required", "reinstallPending": true,
		"oauthUrl": base + "/oauth", "installUrl": base + "/install-on-team", "appTokenUrl": base + "/general",
	} {
		if update[key] != want {
			t.Errorf("update %s = %v, want %v", key, update[key], want)
		}
	}
	check := func(mux *http.ServeMux, pending bool) {
		t.Helper()
		a := bridgeJSON(t, mux, "GET", "status", nil)["primaryManifestAudit"].(map[string]any)
		if a["appId"] != "A111111" || a["upgradeNeeded"] != pending || (a["reinstallPending"] == true) != pending || !reflect.DeepEqual(a["missingCredentials"], []any{}) {
			t.Fatalf("unexpected status %v", a)
		}
		if _, ok := a["diff"]; ok && pending {
			t.Fatal("a clean diff would mark an unverified install complete")
		}
	}
	check(mux, true)
	audit := bridgeJSON(t, mux, "POST", "apps/audit", body)
	if audit["oauth_url"] != base+"/oauth" || audit["reinstall_pending"] != true || !strings.Contains(audit["next_steps"].(string), "Reinstall") {
		t.Fatal("audit lost the installation handoff")
	}
	wantDiff := map[string]any{
		"missing_scopes": []any{}, "missing_user_scopes": []any{}, "missing_events": []any{},
		"socket_mode_enabled": true, "messages_tab_enabled": true, "messages_tab_read_only_enabled": false, "needs_update": false,
	}
	if !reflect.DeepEqual(audit["diff"], wantDiff) {
		t.Fatalf("unexpected audit diff: %v", audit["diff"])
	}
	check(mux, true)
	bridgeJSON(t, mux, "POST", "apps/update", body)
	bridgeJSON(t, mux, "PUT", "apps/tokens", map[string]string{"configurationToken": newAccess, "refreshToken": newRefresh})
	bridgeJSON(t, mux, "PUT", "config", map[string]string{"primaryAppToken": "xapp-1-A222222-other"})
	if a := m.Status(t.Context()).PrimaryAudit; a.ReinstallPending || a.AppID != "A222222" {
		t.Fatal("pending grants leaked to a different app")
	}
	bridgeJSON(t, mux, "PUT", "config", map[string]string{"primaryAppToken": "xapp-1-A111111-replaced", "primaryBotToken": botSecret, "userToken": "xoxp-fixture"})
	check(mux, true)
	bridgeJSON(t, mux, "PUT", "config", map[string]string{"primaryBotToken": "xoxb-reinstalled"})
	check(mux, true)

	restarted, err := NewManager(ManagerOptions{DataDir: t.TempDir(), Secrets: m.secrets, Host: m.host, SlackAPIBaseURL: m.apiBaseURL})
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close(t.Context())
	mux = http.NewServeMux()
	restarted.RegisterRoutes(mux)
	check(mux, true)
	bridgeJSON(t, mux, "PUT", "config", map[string]string{"userToken": "xoxp-reinstalled"})
	check(mux, false)
	saved, err := m.secrets.Load()
	if err != nil || saved.PrimaryReinstall != nil {
		t.Fatal("reinstall confirmation was not persisted")
	}
}

func TestPrimaryReinstallOnlyForChangedPermissions(t *testing.T) {
	for _, tc := range []struct {
		name          string
		change        func(*SlackAppManifest)
		flag, pending bool
		replacement   map[string]string
	}{
		{"settings only", func(a *SlackAppManifest) { a.Settings.SocketModeEnabled = false }, false, false, nil},
		{"bot only", func(a *SlackAppManifest) { a.OAuthConfig.Scopes.Bot = nil }, false, true, map[string]string{"primaryBotToken": "xoxb-new"}},
		{"user only", func(a *SlackAppManifest) { a.OAuthConfig.Scopes.User = nil }, true, true, map[string]string{"userToken": "xoxp-new"}},
		{"Slack signal only", func(a *SlackAppManifest) {}, true, true, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, mux, granted := primaryFixture(t, tc.change, tc.flag)
			update := bridgeJSON(t, mux, "POST", "apps/update", map[string]string{"botId": "primary", "appId": "A111111"})
			a := m.Status(t.Context()).PrimaryAudit
			if a.ReinstallPending != tc.pending || a.UpgradeNeeded != tc.pending || update["reinstallPending"] != tc.pending {
				t.Fatalf("unexpected pending status: %+v", a)
			}
			if !tc.pending {
				if a.Diff == nil || a.Diff.NeedsUpdate || update["status"] != "updated" {
					t.Fatal("settings-only repair requested a reinstall")
				}
				return
			}
			if tc.replacement != nil {
				bridgeJSON(t, mux, "PUT", "config", tc.replacement)
			} else {
				test := bridgeJSON(t, mux, "POST", "primary/test", nil)
				if test["ok"] != false || test["authTest"].(map[string]any)["errorCode"] != "missing_scope" || !m.Status(t.Context()).PrimaryAudit.ReinstallPending {
					t.Fatal("successful authentication with stale grants cleared the pending install")
				}
				granted.Store(true)
				bridgeJSON(t, mux, "POST", "primary/test", map[string]string{"botToken": "xoxb-preview"})
				if !m.Status(t.Context()).PrimaryAudit.ReinstallPending {
					t.Fatal("preview credentials changed the saved installation")
				}
				if bridgeJSON(t, mux, "POST", "primary/test", nil)["ok"] != true {
					t.Fatal("expected grant confirmation with unchanged tokens")
				}
			}
			if a := m.Status(t.Context()).PrimaryAudit; a.ReinstallPending || a.UpgradeNeeded || a.Diff == nil || a.Diff.NeedsUpdate {
				t.Fatalf("installation did not clear: %+v", a)
			}
		})
	}
}

func TestManagementWarningHistoryAndResolution(t *testing.T) {
	m := fakeManager(t, http.NotFound)
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	const rename, topic = "conversations.rename", "conversations.setTopic"
	deny := func(op, target, code string) {
		m.managementResult(op, target, &SlackAPIError{Method: op, Code: code})
	}
	deny(rename, "C1", "missing_scope")
	first := m.Status(t.Context())
	deny(topic, "C1", "invalid_auth")
	deny(rename, "C2", "missing_scope")
	deny(rename, "C1", "ratelimited")
	deny(topic, "C1", "invalid_auth")
	wire := bridgeJSON(t, mux, "GET", "status", nil)
	latest := wire["managementWarning"].(map[string]any)
	all := wire["managementWarnings"].([]any)
	if len(latest) != 4 || latest["operation"] != topic || latest["target"] != "C1" || latest["code"] != "invalid_auth" || len(all) != 4 || !reflect.DeepEqual(latest, all[0]) {
		t.Fatalf("unexpected warnings %v", all)
	}
	if _, err := time.Parse(time.RFC3339Nano, latest["at"].(string)); err != nil {
		t.Fatal(err)
	}
	if first.ManagementWarning.Operation != rename || len(first.ManagementWarnings) != 1 {
		t.Fatal("later failures changed a previous snapshot")
	}
	m.managementResult(topic, "C1", nil)
	s := m.Status(t.Context())
	if len(s.ManagementWarnings) != 3 || s.ManagementWarning.Code != "rate_limited" || s.ManagementWarnings[2].Code != "missing_scope" {
		t.Fatal("resolving the latest warning erased an older failure")
	}
	m.managementResult(rename, "C1", nil)
	s = m.Status(t.Context())
	if len(s.ManagementWarnings) != 1 || s.ManagementWarning.Target != "C2" {
		t.Fatal("retry did not resolve only the matching operation and target")
	}
	m.managementResult(rename, "C2", nil)
	for key := range bridgeJSON(t, mux, "GET", "status", nil) {
		if key == "managementWarning" || key == "managementWarnings" {
			t.Fatal("empty warning fields must be omitted")
		}
	}
}
