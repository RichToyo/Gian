package mcp

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type recordingBrowserRuntime struct {
	method    string
	callerID  string
	sessionID string
}

func (r *recordingBrowserRuntime) CallBrowser(_ context.Context, method string, _ map[string]any, callerID, sessionID string) (json.RawMessage, error) {
	r.method = method
	r.callerID = callerID
	r.sessionID = sessionID
	return json.RawMessage(`{"tab_id":"tab-1","ok":true}`), nil
}

func TestBrowserToolsRoundTripAndPABotGrants(t *testing.T) {
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(t.TempDir(), "gian.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Writer().Exec("INSERT INTO sessions(id,executor,name,status) VALUES('session-1','claude','Coding','idle')"); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"browser.scroll", "browser.batch", "browser.diagnostics"} {
		runtime := &recordingBrowserRuntime{}
		dispatcher := &Dispatcher{db: db, browser: runtime}
		result := dispatcher.execBrowser(context.Background(), Actor{
			Kind: ActorInternalSession, SessionID: "session-1", Role: RoleStandard,
		}, "request-1", method, map[string]any{"tab_id": "tab-1"})
		if !result.OK {
			t.Fatalf("%s failed: %#v", method, result.Error)
		}
		if runtime.method != method || runtime.callerID != "internal-session:session-1" || runtime.sessionID != "session-1" {
			t.Fatalf("unexpected broker identity: %#v", runtime)
		}
	}

	grants := PABotToolGrants(false)
	for _, tool := range AllCanonicalTools() {
		if len(tool.Name) >= 8 && tool.Name[:8] == "browser." {
			found := false
			for _, grant := range grants {
				found = found || grant == tool.Name
			}
			if !found {
				t.Errorf("PA Bot grant missing %s", tool.Name)
			}
		}
	}
}

func TestBrowserToolsRejectExternalGroupAndIgnoreLegacyBotPreferences(t *testing.T) {
	runtime := &recordingBrowserRuntime{}
	dispatcher := &Dispatcher{browser: runtime}
	external := dispatcher.execBrowser(context.Background(), Actor{
		Kind: ActorInternalSession, SessionID: "bot-session", BotID: "bot-1", Role: RolePABot,
		SearchScope: pa.SearchScope("external_group"),
	}, "request-1", "browser.tabs", map[string]any{})
	if external.OK || external.Error.Code != ErrCodePermissionDenied || runtime.method != "" {
		t.Fatalf("external_group turn was not denied: %#v", external)
	}

	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions(id,executor,name,status) VALUES('bot-session','claude','Bot','idle')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,mcp_opt_outs_json) VALUES('bot-1','Bot','bot-session','["browser-use"]')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions(id,executor,name,status) VALUES('bot-session-2','claude','Bot2','idle')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,mcp_opt_outs_json) VALUES('bot-2','Bot2','bot-session-2','[]')`); err != nil {
		t.Fatal(err)
	}
	dispatcher.db = db
	optedOut := dispatcher.execBrowser(ctx, Actor{
		Kind: ActorInternalSession, SessionID: "bot-session", BotID: "bot-1", Role: RolePABot,
		SearchScope: pa.SearchScopeDM,
	}, "request-2", "browser.tabs", map[string]any{})
	if !optedOut.OK || runtime.method != "browser.tabs" {
		t.Fatalf("legacy bot opt-outs blocked browser access: %#v", optedOut)
	}

	channelAllowed := dispatcher.execBrowser(ctx, Actor{
		Kind: ActorInternalSession, SessionID: "bot-session-2", BotID: "bot-2", Role: RolePABot,
		SearchScope: pa.SearchScopeChannel,
	}, "request-3", "browser.tabs", map[string]any{})
	if !channelAllowed.OK || runtime.method != "browser.tabs" {
		t.Fatalf("owner IM channel turn should allow browser.tabs when not opted out: %#v", channelAllowed)
	}
}
