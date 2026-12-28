package slackbridge

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func fakeManager(t *testing.T, handler http.HandlerFunc) *Manager {
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	host := newTestHostAdapter(t, LocalBotInfo{ID: "one", DisplayName: "Fixture Bot"}, LocalBotInfo{ID: "two", DisplayName: "Second"})
	return newTestManager(t, host, &mockSlackServer{srv: srv})
}

func TestManifestLifecycle(t *testing.T) {
	var rotations, deletions, creates atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if r.Method != "POST" {
			t.Error("expected POST")
		}
		if r.URL.Path == "/api/tooling.tokens.rotate" {
			rotations.Add(1)
			if r.PostFormValue("refresh_token") != "xoxe-old" || auth != "" {
				t.Error("bad rotation request")
			}
			fmt.Fprint(w, `{"ok":true,"token":"xoxe.xoxp-new","refresh_token":"xoxe-new"}`)
			return
		}
		if auth == "Bearer xoxe.xoxp-old" {
			fmt.Fprint(w, `{"ok":false,"error":"token_expired"}`)
			return
		}
		if auth != "Bearer xoxe.xoxp-new" {
			t.Error("missing rotated token")
		}
		if r.URL.Path != "/api/apps.manifest.create" && r.URL.Path != "/api/apps.manifest.validate" && r.PostFormValue("app_id") != "A_FIXTURE" {
			t.Error("missing app ID")
		}
		switch r.URL.Path {
		case "/api/apps.manifest.export":
			fmt.Fprint(w, `{"ok":true,"manifest":{"display_information":{"name":"Existing"}}}`)
		case "/api/apps.manifest.validate", "/api/apps.manifest.create", "/api/apps.manifest.update":
			raw := r.PostFormValue("manifest")
			var manifest SlackAppManifest
			if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
				t.Error(err)
			}
			home := manifest.Features.AppHome
			if !home.MessagesTabEnabled || home.MessagesTabReadOnlyEnabled || !manifest.Settings.SocketModeEnabled ||
				strings.Contains(raw, "agent_view") || strings.Contains(raw, "assistant_view") ||
				strings.Contains(raw, "assistant_") || strings.Contains(raw, "assistant:write") {
				t.Error("not Apps mode")
			}
			for _, s := range []string{"files:write", "users:read", "channels:history", "groups:history", "groups:write", "member_joined_channel", "message.im", "reaction_added"} {
				if !strings.Contains(raw, s) {
					t.Errorf("missing %s", s)
				}
			}
			if strings.HasSuffix(r.URL.Path, "create") {
				creates.Add(1)
			}
			fmt.Fprint(w, `{"ok":true,"app_id":"A_FIXTURE","credentials":{"client_secret":"discard-me"},"oauth_authorize_url":"https://slack.com/oauth/v2/authorize?client_id=example"}`)
		case "/api/apps.manifest.delete":
			deletions.Add(1)
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Errorf("unexpected method %s", r.URL.Path)
		}
	})
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	call := func(action string, body map[string]string, status int) string {
		t.Helper()
		method := "POST"
		if action == "tokens" {
			method = "PUT"
		}
		rec := doSlackAPIReq(t, mux, method, "/api/slack-bridge/apps/"+action, body)
		raw := rec.Body.String()
		if rec.Code != status || rec.Header().Get("Cache-Control") != "no-store" || strings.Contains(raw, "xoxe") || strings.Contains(raw, "discard-me") {
			t.Fatalf("bad %s response: status %d", action, rec.Code)
		}
		return raw
	}
	call("create", map[string]string{"botId": "one"}, 400)
	call("tokens", map[string]string{"configurationToken": "xoxe.xoxp-old", "refreshToken": "xoxe-old"}, 200)
	checkInstall := func(raw string) {
		t.Helper()
		var result struct{ InstallURL, AppTokenURL, Status string }
		if json.Unmarshal([]byte(raw), &result) != nil || result.InstallURL != "https://api.slack.com/apps/A_FIXTURE/install-on-team" ||
			result.AppTokenURL != "https://api.slack.com/apps/A_FIXTURE/general" || result.Status != "install_required" || strings.Contains(raw, "/oauth/") {
			t.Fatal("invalid installation handoff")
		}
	}
	checkInstall(call("create", map[string]string{"botId": "one"}, 200))
	bundle, err := m.secrets.Load()
	if err != nil || bundle.ConfigurationToken != "xoxe.xoxp-new" || bundle.RefreshToken != "xoxe-new" {
		t.Fatal("rotation not persisted")
	}
	checkInstall(call("update", map[string]string{"botId": "one", "appId": "A_FIXTURE"}, 200))
	call("delete", map[string]string{"appId": "A_FIXTURE"}, 400)
	call("delete", map[string]string{"appId": "A_FIXTURE", "confirmAppId": "A_OTHER"}, 400)
	call("delete", map[string]string{"appId": "A_FIXTURE", "confirmAppId": "A_FIXTURE"}, 200)
	if rotations.Load() != 1 || deletions.Load() != 1 || creates.Load() != 1 {
		t.Fatal("unexpected operation counts")
	}
	call("tokens", map[string]string{"configurationToken": "", "refreshToken": ""}, 200)
	if m.Status(context.Background()).HasConfigurationToken {
		t.Fatal("token not cleared")
	}
}

func TestExistingBoundAppsNotUpdatedWithoutExplicitUpdate(t *testing.T) {
	var manifestCalls atomic.Int32
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/apps.manifest.") {
			manifestCalls.Add(1)
			fmt.Fprint(w, `{"ok":true,"app_id":"A_EXISTING"}`)
			return
		}
		switch r.URL.Path {
		case "/api/auth.test":
			fmt.Fprint(w, `{"ok":true,"user_id":"U_LOCAL","bot_id":"B_LOCAL"}`)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[]}`)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[]}`)
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	})
	ctx := context.Background()
	botTok, appTok, appID := "xoxb-existing", "xapp-existing", "A_EXISTING"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{
		SlackAppID: &appID,
		BotToken:   &botTok,
		AppToken:   &appTok,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
	if err := m.reconcile(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if manifestCalls.Load() != 0 {
		t.Fatalf("existing bound apps must not be auto-updated on reconcile, got %d manifest calls", manifestCalls.Load())
	}
}

func TestOwnerUploadTransport(t *testing.T) {
	for _, channel := range []string{"D_FIXTURE", "C_FIXTURE"} {
		for _, mode := range []string{"owner", "missing_scope", "absent", "failed", "caption"} {
			t.Run(channel+"/"+mode, func(t *testing.T) {
				var ownerAttempts, completed, posts, uploads atomic.Int32
				m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
					auth := r.Header.Get("Authorization")
					switch r.URL.Path {
					case "/api/chat.postMessage":
						posts.Add(1)
						var post struct{ Text, Channel string }
						_ = json.NewDecoder(r.Body).Decode(&post)
						if post.Channel != channel || (mode == "failed" && (uploads.Load() != 1 || !strings.Contains(post.Text, "Shared attachment: image.png"))) {
							t.Errorf("unexpected post: %+v", post)
						}
						if mode == "failed" {
							fmt.Fprint(w, `{"ok":true,"ts":"100.100"}`)
							return
						}
						if auth == "Bearer xoxp-owner" {
							fmt.Fprint(w, `{"ok":false,"error":"missing_scope"}`)
							return
						}
						if auth != "Bearer xoxb-one" {
							t.Error("wrong bot transport")
						}
						fmt.Fprint(w, `{"ok":true,"ts":"100.100"}`)
					case "/api/files.getUploadURLExternal":
						if r.PostFormValue("filename") != "image.png" {
							t.Error("filename")
						}
						if auth == "Bearer xoxp-owner" {
							ownerAttempts.Add(1)
							if mode == "missing_scope" {
								fmt.Fprint(w, `{"ok":false,"error":"missing_scope"}`)
								return
							}
						}
						fmt.Fprintf(w, `{"ok":true,"file_id":"F_EXAMPLE","upload_url":"http://%s/upload"}`, r.Host)
					case "/upload":
						uploads.Add(1)
						data, _ := io.ReadAll(r.Body)
						if auth != "" || string(data) != "fixture" {
							t.Error("bad external upload")
						}
					case "/api/files.completeUploadExternal":
						var payload map[string]any
						_ = json.NewDecoder(r.Body).Decode(&payload)
						expected := "Bearer xoxb-one"
						if mode == "owner" || mode == "failed" || mode == "caption" {
							expected = "Bearer xoxp-owner"
						}
						if auth != expected || payload["channel_id"] != channel {
							t.Error("wrong completion identity or destination")
						}
						if mode == "caption" && payload["initial_comment"] != "My caption" {
							t.Errorf("expected bundled initial_comment %q, got %v", "My caption", payload["initial_comment"])
						}
						if mode != "caption" && payload["initial_comment"] != nil {
							t.Errorf("unexpected initial_comment for %s: %v", mode, payload["initial_comment"])
						}
						completed.Add(1)
						if mode == "failed" {
							fmt.Fprint(w, `{"ok":false,"error":"upload_failed"}`)
							return
						}
						fmt.Fprint(w, `{"ok":true}`)
					default:
						t.Errorf("unexpected %s", r.URL.Path)
					}
				})
				ctx := context.Background()
				bot, app, id := "xoxb-one", "xapp-one", "A_ONE"
				req := BotUpsertRequest{BotToken: &bot, AppToken: &app, SlackAppID: &id}
				if channel[0] == 'D' {
					req.DMChannelID = &channel
				}
				if _, _, err := m.UpsertBot(ctx, "one", req); err != nil {
					t.Fatal(err)
				}
				other := "xapp-two"
				req.AppToken = &other
				if _, _, err := m.UpsertBot(ctx, "two", req); err == nil {
					t.Fatal("accepted duplicate app ID")
				}
				if mode != "absent" {
					owner := "xoxp-owner"
					st, err := m.UpdateConfig(ctx, ConfigUpdateRequest{UserToken: &owner})
					if err != nil || !st.HasUserToken {
						t.Fatal("user token not set")
					}
				}
				if channel[0] == 'C' {
					m.workspace.channels = map[string][]string{channel: {"bot_one"}}
					if _, err := m.bindChannel(ctx, channel, "fixture", []string{"bot_one"}); err != nil {
						t.Fatal(err)
					}
				}
				cid, ok, _ := m.store.GianConvForSlack(channel)
				if !ok {
					t.Fatal("channel not bound")
				}
				lc := m.host.LocalClient()
				ref, err := lc.UploadAttachment(ctx, cid, "image.png", strings.NewReader("fixture"))
				if err != nil {
					t.Fatal(err)
				}
				body := ""
				if mode == "caption" {
					body = "My caption"
				}
				msg, err := lc.SendMessage(ctx, c.SendMessageCmd{ClientMsgID: "owner-upload", ConversationID: cid, Actor: m.host.LocalOwner(), Body: body, Attachments: []c.AttachmentRef{ref}})
				if err != nil {
					t.Fatal(err)
				}
				if err = m.mirrorGianMessage(ctx, msg, false); err != nil {
					t.Fatal(err)
				}
				if err = m.mirrorGianMessage(ctx, msg, false); err != nil {
					t.Fatal(err)
				}
				if mode == "failed" {
					if posts.Load() != 1 {
						t.Fatalf("expected one text post, got %d", posts.Load())
					}
				} else {
					if posts.Load() != 0 {
						t.Fatalf("expected 0 chat.postMessage calls for mode=%s, got %d", mode, posts.Load())
					}
					m.HandleSlackEvent(ctx, SlackEvent{Type: "message", Subtype: "file_share", Channel: channel, TS: "123.456", User: "U_TEST", Text: body, Files: []SlackFile{{ID: "F_EXAMPLE"}}})
					if mapping, ok, err := m.store.GetMessageBySlackTS(channel, "123.456"); err != nil || !ok || mapping.GianMsgID != msg.ID {
						t.Fatal("file share not mapped")
					}
				}
				if uploads.Load() != 1 || completed.Load() != 1 || (ownerAttempts.Load() == 1) != (mode != "absent") {
					t.Fatal("unexpected upload attempts")
				}
			})
		}
	}
}

func TestLegacyTimestampMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bridge.db")
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(strings.Replace(bridgeSchema, "slack_ts TEXT NOT NULL,", "slack_ts TEXT NOT NULL UNIQUE,", 1))
	if err != nil {
		t.Fatal(err)
	}
	legacy := &Store{db: db}
	if err = legacy.PutMessageMap(MessageMapping{GianMsgID: "one", SlackChannelID: "C_ONE", SlackTS: "1.000"}); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.PutMessageMap(MessageMapping{GianMsgID: "two", SlackChannelID: "C_TWO", SlackTS: "1.000"}); err != nil {
		t.Fatal(err)
	}
	if err = s.PutMessageMap(MessageMapping{GianMsgID: "three", SlackChannelID: "C_ONE", SlackTS: "1.000"}); err == nil {
		t.Fatal("duplicate accepted")
	}
	if row, ok, err := s.GetMessageBySlackTS("C_ONE", "1.000"); err != nil || !ok || row.GianMsgID != "one" {
		t.Fatal("old mapping lost")
	}
}
