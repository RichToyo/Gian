package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Both read tools, on the current and on the older IM runtime: the first call
// returns the end of a long conversation or thread, and next_cursor leads back
// to its start.
func TestReadToolsPageFromTheNewestMessageBack(t *testing.T) {
	for _, v2 := range []bool{true, false} {
		t.Run(fmt.Sprintf("v2=%v", v2), func(t *testing.T) {
			ctx := context.Background()
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			dir := t.TempDir()
			db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = db.Close() }()
			evBus, hub := bus.New(), ws.NewHub(ws.HubOptions{Logger: logger})
			defer evBus.Close()
			defer func() { _ = hub.Close(ctx) }()
			cfg := config.Config{Host: "127.0.0.1", Port: 8995, DataDir: dir, IMV2Enabled: v2}
			rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, hub, nil, nil, logger)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = rt.Close(ctx) }()
			bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Reader"})
			if err != nil {
				t.Fatal(err)
			}

			conv, root := "", ""
			send := func(body, root string) string {
				t.Helper()
				if v2 {
					msg, err := rt.IMV2.LocalClient().SendMessage(ctx, contract.SendMessageCmd{
						ClientMsgID: "client-" + body, Actor: rt.IMV2.LocalOwner(), ConversationID: conv, Body: body, RootID: root,
					})
					if err != nil {
						t.Fatal(err)
					}
					return msg.ID
				}
				in := im.SendInput{Body: body}
				if root != "" {
					in.RootID = &root
				}
				res, err := rt.IM.SendMessage(ctx, conv, in)
				if err != nil {
					t.Fatal(err)
				}
				return res.Message.ID
			}
			// Nobody is mentioned, so these messages do not wake the bot.
			if v2 {
				rt.IMV2.SyncLocalBot(ctx, imv2.LocalBot{ID: bot.ID, MemberID: "bot_" + bot.ID, Handle: "reader", DisplayName: "Reader"})
				channel, _, err := rt.IMV2.CreateLocalChannel(ctx, "long", "", []string{"bot_" + bot.ID}, false)
				if err != nil {
					t.Fatal(err)
				}
				conv = channel.ID
			} else {
				syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)
				channel, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "long", MemberIDs: []string{"bot_" + bot.ID}})
				if err != nil {
					t.Fatal(err)
				}
				conv = channel.ID
			}
			root = send("root", "")
			posts, replies := []string{"root"}, []string{"root"}
			for i := range 60 {
				posts = append(posts, fmt.Sprintf("post %d", i))
				replies = append(replies, fmt.Sprintf("reply %d", i))
				send(posts[i+1], "")
				send(replies[i+1], root)
			}

			cred, err := rt.Creds.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
				SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot, ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
			})
			if err != nil {
				t.Fatal(err)
			}
			actor, err := rt.Creds.AuthenticateBearer(ctx, "Bearer "+cred.Token)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := rt.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "catch up", TurnSource: "dm"}); err != nil {
				t.Fatal(err)
			}

			for tool, target := range map[string]string{"im.messages.read": "conversation_id", "pa.channel.read": "channel_id"} {
				call := func(params map[string]any) mcp.ToolResult {
					params[target] = conv
					return rt.Dispatcher.Dispatch(ctx, actor, "read", tool, params, "")
				}
				read := func(params map[string]any) im.BotChannelHistoryResponse {
					t.Helper()
					res := call(params)
					if !res.OK {
						t.Fatalf("%s: %+v", tool, res.Error)
					}
					return res.Data.(im.BotChannelHistoryResponse)
				}
				for _, view := range []struct {
					params map[string]any
					want   []string
				}{{map[string]any{}, posts}, {map[string]any{"root_id": root}, replies}} {
					page := read(view.params)
					threadRoot := page.Root
					if thread := view.params["root_id"] != nil; thread != (threadRoot != nil) || thread && threadRoot.Body != "root" {
						t.Fatalf("%s %v: root = %+v", tool, view.params, threadRoot)
					}
					if n := len(page.Messages); n != 50 || page.Messages[49].Body != view.want[60] {
						t.Fatalf("%s %v: the first page has %d messages and ends with %q", tool, view.params, n, page.Messages[n-1].Body)
					}
					var got []string
					for {
						var bodies []string
						for _, m := range page.Messages {
							bodies = append(bodies, m.Body)
						}
						got = append(bodies, got...)
						if !page.HasMore {
							break
						}
						if len(got) > len(view.want) {
							t.Fatalf("%s %v: the cursor does not advance", tool, view.params)
						}
						view.params["cursor"] = page.NextCursor
						page = read(view.params)
					}
					// The older runtime lists a thread without its root.
					if threadRoot != nil && !slices.Contains(got, "root") {
						got = append([]string{threadRoot.Body}, got...)
					}
					if !slices.Equal(got, view.want) {
						t.Fatalf("%s %v: read %q", tool, view.params, got)
					}
				}
				res := call(map[string]any{"cursor": "nonsense"})
				if res.OK || res.Error.Code == mcp.ErrCodeInternalError || !strings.Contains(res.Error.Message, "cursor") {
					t.Fatalf("%s with a bad cursor: %+v", tool, res.Error)
				}
			}
			// The older runtime cannot center a page. It says so.
			res := rt.Dispatcher.Dispatch(ctx, actor, "read", "pa.channel.read", map[string]any{"channel_id": conv, "epoch": "1", "around": root}, "")
			if res.OK != v2 || !v2 && res.Error.Code != mcp.ErrCodeInvalidArgument {
				t.Fatalf("around: %+v", res)
			}
		})
	}
}
