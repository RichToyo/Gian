package imv2_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestNormalizeReactionEmojiParity(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"👎", "👎"},
		{"👎\ufe0f", "👎"},
		{"-1", "👎"},
		{":-1:", "👎"},
		{"-1::skin-tone-2", "👎"},
		{"thumbsdown", "👎"},
		{":thumbsdown:", "👎"},
		{"thumbs_down", "👎"},
		{"THUMBSDOWN", "👎"},
		{"👍", "👍"},
		{"👍\ufe0f", "👍"},
		{"+1", "👍"},
		{":+1:", "👍"},
		{"+1::skin-tone-3", "👍"},
		{"thumbsup", "👍"},
		{":thumbsup:", "👍"},
		{"thumbs_up", "👍"},
		{"heart", "❤️"},
		{"❤", "❤️"},
		{"white_check_mark", "✅"},
		{"heavy_check_mark", "✅"},
		{"   ", ""},
	}
	for _, tc := range cases {
		if got := imv2.NormalizeReactionEmoji(tc.in); got != tc.want {
			t.Fatalf("NormalizeReactionEmoji(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestThumbsDownReactionNormalizationAndPABridgeProjection(t *testing.T) {
	ctx := context.Background()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-local-rx",
		WSHub:       &captureBroadcaster{},
		Bus:         bus.New(),
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()
	rt.RegisterLocalBot(imv2.LocalBot{
		ID:          "helper",
		MemberID:    "bot_helper",
		Handle:      "helper",
		DisplayName: "Helper Bot",
	})
	rt.Start(ctx)

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	createRec := doIMJSON(t, mux, http.MethodPost, "/api/im/conversations", map[string]any{
		"name":       "rx-channel",
		"member_ids": []string{"bot_helper"},
	})
	if createRec.Code != http.StatusOK && createRec.Code != http.StatusCreated {
		t.Fatalf("create channel: %d %s", createRec.Code, createRec.Body.String())
	}
	var convResp struct {
		Conversation struct {
			ID string `json:"id"`
		} `json:"conversation"`
	}
	_ = json.Unmarshal(createRec.Body.Bytes(), &convResp)
	convID := convResp.Conversation.ID

	sendRec := doIMJSON(t, mux, http.MethodPost, "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body": "Test feedback message",
	})
	if sendRec.Code != http.StatusOK && sendRec.Code != http.StatusCreated {
		t.Fatalf("send message: %d %s", sendRec.Code, sendRec.Body.String())
	}
	var msgResp struct {
		Message struct {
			ID string `json:"id"`
		} `json:"message"`
	}
	_ = json.Unmarshal(sendRec.Body.Bytes(), &msgResp)
	msgID := msgResp.Message.ID

	// 1. Owner reacts via HTTP with "-1", "thumbsdown", and "👎" -> single canonical "👎" with no duplicates.
	for _, alias := range []string{"-1", "thumbsdown", "👎", ":-1:"} {
		rec := doIMJSON(t, mux, http.MethodPost, "/api/im/conversations/"+convID+"/messages/"+msgID+"/reactions", map[string]any{
			"emoji": alias,
			"on":    true,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("react %q: %d %s", alias, rec.Code, rec.Body.String())
		}
		var body struct {
			Reactions []im.Reaction `json:"reactions"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if len(body.Reactions) != 1 || body.Reactions[0].Emoji != "👎" || len(body.Reactions[0].MemberIDs) != 1 {
			t.Fatalf("after alias %q expected single canonical 👎 reaction, got %+v", alias, body.Reactions)
		}
	}

	// 2. Bot reacts via MCP im.messages.manage(action="react") with "thumbsdown" and "-1" -> merges onto the same "👎".
	drv := rt.NewChannelDriver()
	for _, alias := range []string{"thumbsdown", "-1", "👎"} {
		res, err := drv.CallIM(ctx, "helper", "turn-1", "im.messages.manage", map[string]any{
			"conversation_id": convID,
			"message_id":      msgID,
			"action":          "react",
			"emoji":           alias,
			"present":         true,
		})
		if err != nil {
			t.Fatalf("CallIM react %q: %v", alias, err)
		}
		resMap, ok := res.(map[string]any)
		if !ok {
			t.Fatalf("expected map result, got %T", res)
		}
		rxList, ok := resMap["reactions"].([]im.Reaction)
		if !ok || len(rxList) != 1 || rxList[0].Emoji != "👎" || len(rxList[0].MemberIDs) != 2 {
			t.Fatalf("expected 1 canonical 👎 reaction with 2 members after %q, got %+v", alias, rxList)
		}
	}

	// 3. PABridge.SetReaction and GetHistory project "👎" cleanly without dropping or duplicating it.
	bridge := rt.NewPABridge()
	setRes, err := bridge.SetReaction(ctx, convID, msgID, "thumbsdown", true)
	if err != nil {
		t.Fatalf("PABridge.SetReaction: %v", err)
	}
	projected, ok := setRes["reactions"].([]map[string]any)
	if !ok || len(projected) != 2 {
		t.Fatalf("expected 2 projected 👎 entries (owner + helper), got %+v", setRes["reactions"])
	}
	for _, entry := range projected {
		if entry["emoji"] != "👎" {
			t.Fatalf("expected projected emoji 👎, got %+v", entry)
		}
	}

	// 4. Bot removes its reaction via "thumbsdown" alias; owner removes via "-1" alias -> zero reactions remain.
	if _, err := drv.CallIM(ctx, "helper", "turn-1", "im.messages.manage", map[string]any{
		"conversation_id": convID,
		"message_id":      msgID,
		"action":          "react",
		"emoji":           "thumbsdown",
		"present":         false,
	}); err != nil {
		t.Fatalf("remove bot thumbsdown: %v", err)
	}
	offRes, err := bridge.SetReaction(ctx, convID, msgID, "-1", false)
	if err != nil {
		t.Fatalf("remove owner -1: %v", err)
	}
	remaining, ok := offRes["reactions"].([]map[string]any)
	if !ok || len(remaining) != 0 {
		t.Fatalf("expected 0 remaining reactions, got %+v", offRes["reactions"])
	}

	// 5. Legacy raw "-1" stored directly in SDK deduplicates cleanly with "👎" and removes cleanly.
	if err := rt.Client().ToggleReaction(ctx, contract.ToggleReactionCmd{
		OpID:           "legacy-minus-one",
		Actor:          rt.Owner(),
		ConversationID: convID,
		MessageID:      msgID,
		Emoji:          "-1",
	}); err != nil {
		t.Fatalf("seed legacy -1: %v", err)
	}
	if _, err := drv.ReactEntry(ctx, pa.ChannelReactRequest{
		BotID:   "helper",
		EntryID: msgID,
		Emoji:   "👎",
		Present: true,
	}); err != nil {
		t.Fatalf("ReactEntry 👎: %v", err)
	}
	getRec := doIMJSON(t, mux, http.MethodGet, "/api/im/conversations/"+convID+"/messages/"+msgID+"/reactions", nil)
	if getRec.Code != http.StatusOK {
		t.Fatalf("get reactions: %d %s", getRec.Code, getRec.Body.String())
	}
	var merged struct {
		Reactions []im.Reaction `json:"reactions"`
	}
	_ = json.Unmarshal(getRec.Body.Bytes(), &merged)
	if len(merged.Reactions) != 1 || merged.Reactions[0].Emoji != "👎" || len(merged.Reactions[0].MemberIDs) != 2 {
		t.Fatalf("expected legacy -1 merged with 👎 into 1 entry with 2 members, got %+v", merged.Reactions)
	}
	// Removing owner's "👎" removes the legacy "-1" cleanly too.
	remRes, err := bridge.SetReaction(ctx, convID, msgID, "👎", false)
	if err != nil {
		t.Fatalf("remove legacy -1 via 👎: %v", err)
	}
	remProjected, _ := remRes["reactions"].([]map[string]any)
	if len(remProjected) != 1 || remProjected[0]["emoji"] != "👎" || remProjected[0]["actorId"] != "helper" {
		t.Fatalf("expected only helper 👎 remaining, got %+v", remProjected)
	}
	for _, raw := range []string{"hello", "👍👍", "<script>", " 👎", "thumbsup::junk", "\n"} {
		record := doIMJSON(t, mux, http.MethodPost, "/api/im/conversations/"+convID+"/messages/"+msgID+"/reactions", map[string]any{"emoji": raw, "on": true})
		if record.Code != http.StatusBadRequest {
			t.Errorf("invalid reaction %q: %d", raw, record.Code)
		}
	}
	const emoji = "🧑🏽‍💻"
	result, err := bridge.SetReaction(ctx, convID, msgID, emoji, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range result["reactions"].([]map[string]any) {
		if row["emoji"] == emoji && row["actorId"] != nil {
			return
		}
	}
	t.Fatalf("missing projected ZWJ reaction: %v", result)
}
