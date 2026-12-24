package imv2

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestSetSlackDirectoryPreservesEntriesAndUpdatesAvatars(t *testing.T) {
	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{
		DataDir:          t.TempDir(),
		StandaloneHostID: "host-avatar-test",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer rt.Close(ctx)

	// Seed an existing cross-host Company IM remote bot entry and verify Slack
	// directory updates never delete or rewrite it.
	rt.mu.Lock()
	rt.remoteMembers["mem_company_bot"] = RemoteMemberInfo{
		ID:           "mem_company_bot",
		Kind:         im.MemberKindBot,
		Status:       im.MemberStatusActive,
		Handle:       "company-helper",
		DisplayName:  "Company Helper",
		AvatarURL:    "https://avatars.example.test/company-bot.png",
		HostDeviceID: "dev-peer",
		HostLabel:    "Peer Host",
	}
	rt.mu.Unlock()

	// Seed an initial Slack remote bot with extra metadata + a Slack human member.
	rt.SetSlackDirectory(map[string]RemoteMemberInfo{
		"slack_U_BOT": {
			ID:           "slack_U_BOT",
			Kind:         im.MemberKindBot,
			Handle:       "ci-bot",
			DisplayName:  "CI Bot",
			AvatarURL:    "https://avatars.example.test/ci-v1.png",
			Metadata:     json.RawMessage(`{"custom_tag":"keep-me","avatar_url":"https://avatars.example.test/ci-v1.png"}`),
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
		"slack_U_HUMAN": {
			ID:           "slack_U_HUMAN",
			Kind:         im.MemberKindHuman,
			Handle:       "alex",
			DisplayName:  "Alex",
			AvatarURL:    "https://avatars.example.test/alex-v1.png",
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
	})

	// Create a local Slack-backed channel with both Slack actors and send a message from each.
	lc := rt.LocalClient()
	conv, err := lc.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "create-avatar-chan",
		Actor:     rt.LocalOwner(),
		CompanyID: rt.LocalCompanyID(),
		Kind:      contract.Channel,
		Name:      "avatars",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	botActor := contract.Actor{Kind: contract.Bot, ID: "slack_U_BOT", HostID: "slack"}
	humanActor := contract.Actor{Kind: contract.Human, ID: "slack_U_HUMAN", HostID: "slack"}
	for _, actor := range []contract.Actor{botActor, humanActor} {
		if err := lc.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           "add-" + actor.ID,
			Actor:          rt.LocalOwner(),
			ConversationID: conv.ID,
			Member:         contract.Member{Actor: actor, HostID: "slack", Role: contract.Participant},
		}); err != nil {
			t.Fatalf("UpsertMember %s: %v", actor.ID, err)
		}
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "m-bot",
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "build green",
	}); err != nil {
		t.Fatalf("SendMessage bot: %v", err)
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "m-human",
		Actor:          humanActor,
		ConversationID: conv.ID,
		Body:           "nice work",
	}); err != nil {
		t.Fatalf("SendMessage human: %v", err)
	}
	rt.SlackChannelReady(ctx, conv)

	// Refresh Slack directory with a new avatar for slack_U_BOT (omitting slack_U_HUMAN
	// to verify existing entries are NOT deleted and non-avatar fields/metadata are preserved).
	rt.SetSlackDirectory(map[string]RemoteMemberInfo{
		"slack_U_BOT": {
			ID:           "slack_U_BOT",
			Kind:         im.MemberKindBot,
			Handle:       "renamed-should-not-overwrite",
			DisplayName:  "Renamed Should Not Overwrite",
			AvatarURL:    "https://avatars.example.test/ci-v2.png",
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
	})

	// 1. Cross-host Company IM remote bot directory entry is untouched.
	if cm, ok := rt.lookupRemoteMember("mem_company_bot"); !ok || cm.AvatarURL != "https://avatars.example.test/company-bot.png" || cm.DisplayName != "Company Helper" {
		t.Fatalf("cross-host remoteMembers entry mutated: %+v ok=%v", cm, ok)
	}

	// 2. slack_U_BOT has refreshed avatar v2, preserved DisplayName/Handle and custom metadata tag.
	botInfo, ok := rt.lookupRemoteMember("slack_U_BOT")
	if !ok || botInfo.AvatarURL != "https://avatars.example.test/ci-v2.png" || botInfo.DisplayName != "CI Bot" || botInfo.Handle != "ci-bot" {
		t.Fatalf("unexpected slack_U_BOT after refresh: %+v ok=%v", botInfo, ok)
	}
	var meta map[string]string
	if err := json.Unmarshal(botInfo.Metadata, &meta); err != nil || meta["custom_tag"] != "keep-me" || meta["avatar_url"] != "https://avatars.example.test/ci-v2.png" {
		t.Fatalf("expected custom metadata preserved and avatar_url updated, got %s", string(botInfo.Metadata))
	}

	// 3. slack_U_HUMAN was NOT deleted by partial refresh.
	if humanInfo, ok := rt.lookupRemoteMember("slack_U_HUMAN"); !ok || humanInfo.AvatarURL != "https://avatars.example.test/alex-v1.png" {
		t.Fatalf("slack_U_HUMAN entry should not be deleted: %+v ok=%v", humanInfo, ok)
	}

	// 4. Both ListDirectoryItems and GetHistory surface avatarUrl on Slack bot and human actors.
	bridge := rt.NewPABridge()
	dirItems, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	foundBotAvatar, foundHumanAvatar := false, false
	for _, item := range dirItems {
		if item["channelId"] != conv.ID {
			continue
		}
		for _, m := range item["members"].([]map[string]any) {
			if m["id"] == "slack_U_BOT" && m["avatarUrl"] == "https://avatars.example.test/ci-v2.png" {
				foundBotAvatar = true
			}
			if m["id"] == "slack_U_HUMAN" && m["avatarUrl"] == "https://avatars.example.test/alex-v1.png" {
				foundHumanAvatar = true
			}
		}
	}
	if !foundBotAvatar || !foundHumanAvatar {
		t.Fatalf("expected avatarUrl on both Slack bot (%v) and human (%v) in ListDirectoryItems", foundBotAvatar, foundHumanAvatar)
	}

	hist, err := bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory: %v", err)
	}
	histItems := hist["items"].([]map[string]any)
	if len(histItems) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(histItems))
	}
	if author := histItems[0]["author"].(map[string]any); author["avatarUrl"] != "https://avatars.example.test/ci-v2.png" {
		t.Fatalf("expected Slack bot author avatarUrl v2 in history, got %+v", author)
	}
	if author := histItems[1]["author"].(map[string]any); author["avatarUrl"] != "https://avatars.example.test/alex-v1.png" {
		t.Fatalf("expected Slack human author avatarUrl v1 in history, got %+v", author)
	}
}

func TestSyncLocalBotSlackAvatarRespectsCustomAvatar(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
	})
	if err != nil {
		t.Fatalf("pa.NewEngine: %v", err)
	}

	// Create local bots covering every look schema shape:
	// 1. botNilLook: Look == nil -> filled & refreshed.
	// 2. botEmptyLook: Look == {} -> filled & refreshed.
	// 3. botColorOnly: {"color":"brick"} (legacy color-only monogram) -> filled, color mapped to ember, previous look preserved.
	// 4. botLetterMono: {"kind":"letter","letter":"L","color":"teal"} -> filled, previous look preserved.
	// 5. botCustomImg: uploaded image dataUrl -> untouched.
	// 6. botImageField: legacy {"image":"..."} -> untouched.
	// 7. botLetterWithDataURL: {"kind":"letter","color":"plum","dataUrl":"..."} -> untouched.
	// 8. botImageKindOnly: {"kind":"image","color":"azure"} -> untouched.
	// 9. botUnlinked: monogram bot never passed to Slack sync -> untouched.
	botNilLook, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-nil-look",
		Name: "Nil Look Bot",
	})
	if err != nil {
		t.Fatalf("CreateBot nil-look: %v", err)
	}
	botEmptyLook, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-empty-look",
		Name: "Empty Look Bot",
		Look: &pa.BotLook{},
	})
	if err != nil {
		t.Fatalf("CreateBot empty-look: %v", err)
	}
	botColorOnly, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-color-only",
		Name: "Color Only Bot",
		Look: &pa.BotLook{Color: "brick"},
	})
	if err != nil {
		t.Fatalf("CreateBot color-only: %v", err)
	}
	botLetterMono, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-letter-mono",
		Name: "Letter Monogram Bot",
		Look: &pa.BotLook{Kind: "letter", Letter: "L", Color: "teal"},
	})
	if err != nil {
		t.Fatalf("CreateBot letter-mono: %v", err)
	}
	botCustomImg, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-custom-img",
		Name: "Custom Image Bot",
		Look: &pa.BotLook{Kind: "image", Color: "azure", DataURL: "data:image/png;base64,user-custom"},
	})
	if err != nil {
		t.Fatalf("CreateBot custom-img: %v", err)
	}
	botImageField, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-image-field",
		Name: "Legacy Image Field Bot",
		Look: &pa.BotLook{Color: "rose", Image: "data:image/png;base64,legacy-image-field"},
	})
	if err != nil {
		t.Fatalf("CreateBot image-field: %v", err)
	}
	botLetterWithDataURL, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-letter-dataurl",
		Name: "Letter With DataURL Bot",
		Look: &pa.BotLook{Kind: "letter", Color: "plum", DataURL: "data:image/png;base64,uploaded-then-toggled"},
	})
	if err != nil {
		t.Fatalf("CreateBot letter-dataurl: %v", err)
	}
	botImageKindOnly, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-image-kind",
		Name: "Image Kind Only Bot",
		Look: &pa.BotLook{Kind: "image", Color: "azure"},
	})
	if err != nil {
		t.Fatalf("CreateBot image-kind: %v", err)
	}
	botUnlinked, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-unlinked",
		Name: "Unlinked Local Bot",
		Look: &pa.BotLook{Kind: "letter", Color: "moss"},
	})
	if err != nil {
		t.Fatalf("CreateBot unlinked: %v", err)
	}

	rt, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-local-avatar",
		PAEngine:         paEng,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer rt.Close(ctx)

	for _, b := range []pa.Bot{
		botNilLook, botEmptyLook, botColorOnly, botLetterMono,
		botCustomImg, botImageField, botLetterWithDataURL, botImageKindOnly, botUnlinked,
	} {
		rt.RegisterLocalBot(LocalBot{ID: b.ID, MemberID: "bot_" + b.ID, DisplayName: b.Name})
	}

	// Non-HTTPS or loopback URLs must be rejected.
	if rt.SyncLocalBotSlackAvatar(ctx, botNilLook.ID, "http://avatars.example.test/insecure.png") {
		t.Fatal("insecure http avatar URL should be rejected")
	}
	if rt.SyncLocalBotSlackAvatar(ctx, botNilLook.ID, "https://localhost/local.png") {
		t.Fatal("loopback avatar URL should be rejected")
	}

	// 1. First sync fills nil, empty, color-only, and letter monogram bots; leaves all uploaded/image bots untouched.
	for _, id := range []string{botNilLook.ID, botEmptyLook.ID, botColorOnly.ID, botLetterMono.ID} {
		if !rt.SyncLocalBotSlackAvatar(ctx, id, "https://avatars.example.test/slack-v1.png") {
			t.Fatalf("expected %s to be filled from Slack", id)
		}
	}
	for _, id := range []string{botCustomImg.ID, botImageField.ID, botLetterWithDataURL.ID, botImageKindOnly.ID} {
		if rt.SyncLocalBotSlackAvatar(ctx, id, "https://avatars.example.test/overwrite.png") {
			t.Fatalf("uploaded/image bot %s must NEVER be overwritten", id)
		}
	}

	gotNil, _ := paEng.GetBot(ctx, botNilLook.ID)
	if gotNil.Look == nil || gotNil.Look.Kind != "image" || gotNil.Look.DataURL != "https://avatars.example.test/slack-v1.png" || gotNil.Look.Color == "" || gotNil.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("unexpected botNilLook look after v1 sync: %+v", gotNil.Look)
	}
	gotEmpty, _ := paEng.GetBot(ctx, botEmptyLook.ID)
	if gotEmpty.Look == nil || gotEmpty.Look.Kind != "image" || gotEmpty.Look.DataURL != "https://avatars.example.test/slack-v1.png" || gotEmpty.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("unexpected botEmptyLook look after v1 sync: %+v", gotEmpty.Look)
	}
	gotColor, _ := paEng.GetBot(ctx, botColorOnly.ID)
	if gotColor.Look == nil || gotColor.Look.Kind != "image" || gotColor.Look.Color != "ember" || gotColor.Look.DataURL != "https://avatars.example.test/slack-v1.png" || gotColor.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("unexpected botColorOnly look after v1 sync: %+v", gotColor.Look)
	}
	if prev, ok := rt.GetSlackSyncedBotPreviousLook(ctx, botColorOnly.ID); !ok || prev == nil || prev.Color != "brick" || prev.Kind != "" {
		t.Fatalf("expected previous color-only look preserved, got %+v ok=%v", prev, ok)
	}
	gotLetter, _ := paEng.GetBot(ctx, botLetterMono.ID)
	if gotLetter.Look == nil || gotLetter.Look.Kind != "image" || gotLetter.Look.Color != "teal" || gotLetter.Look.DataURL != "https://avatars.example.test/slack-v1.png" || gotLetter.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("unexpected botLetterMono look after v1 sync: %+v", gotLetter.Look)
	}
	if prev, ok := rt.GetSlackSyncedBotPreviousLook(ctx, botLetterMono.ID); !ok || prev == nil || prev.Kind != "letter" || prev.Letter != "L" || prev.Color != "teal" {
		t.Fatalf("expected previous letter monogram preserved, got %+v ok=%v", prev, ok)
	}

	// Verify all uploaded/image looks and unlinked bot stayed completely untouched.
	if got, _ := paEng.GetBot(ctx, botCustomImg.ID); got.Look == nil || got.Look.DataURL != "data:image/png;base64,user-custom" || got.Look.Source != "" {
		t.Fatalf("botCustomImg look was modified: %+v", got.Look)
	}
	if got, _ := paEng.GetBot(ctx, botImageField.ID); got.Look == nil || got.Look.Image != "data:image/png;base64,legacy-image-field" || got.Look.Source != "" {
		t.Fatalf("botImageField look was modified: %+v", got.Look)
	}
	if got, _ := paEng.GetBot(ctx, botLetterWithDataURL.ID); got.Look == nil || got.Look.Kind != "letter" || got.Look.DataURL != "data:image/png;base64,uploaded-then-toggled" {
		t.Fatalf("botLetterWithDataURL look was modified: %+v", got.Look)
	}
	if got, _ := paEng.GetBot(ctx, botImageKindOnly.ID); got.Look == nil || got.Look.Kind != "image" || got.Look.DataURL != "" {
		t.Fatalf("botImageKindOnly look was modified: %+v", got.Look)
	}
	if got, _ := paEng.GetBot(ctx, botUnlinked.ID); got.Look == nil || got.Look.Kind != "letter" || got.Look.Color != "moss" || got.Look.Source != "" {
		t.Fatalf("botUnlinked look was modified: %+v", got.Look)
	}

	// 2. Idempotent second run with identical URL returns false and performs no update.
	beforeIdempotent, _ := paEng.GetBot(ctx, botColorOnly.ID)
	for _, id := range []string{botNilLook.ID, botColorOnly.ID, botLetterMono.ID} {
		if rt.SyncLocalBotSlackAvatar(ctx, id, "https://avatars.example.test/slack-v1.png") {
			t.Fatalf("idempotent second sync for %s should return false", id)
		}
	}
	afterIdempotent, _ := paEng.GetBot(ctx, botColorOnly.ID)
	if afterIdempotent.UpdatedAt != beforeIdempotent.UpdatedAt {
		t.Fatalf("idempotent second sync unexpectedly rewrote pa_bots row: before=%s after=%s", beforeIdempotent.UpdatedAt, afterIdempotent.UpdatedAt)
	}
	// Observing a still-Slack-filled look via NoteLocalBotLook must keep the marker intact.
	rt.NoteLocalBotLook(ctx, botColorOnly.ID, afterIdempotent.Look)

	// 3. Slack avatar change updates Slack-filled bots to v2 and keeps previous monogram recoverable.
	if !rt.SyncLocalBotSlackAvatar(ctx, botNilLook.ID, "https://avatars.example.test/slack-v2.png") {
		t.Fatal("expected Slack-filled botNilLook to refresh to v2")
	}
	if !rt.SyncLocalBotSlackAvatar(ctx, botColorOnly.ID, "https://avatars.example.test/slack-v2.png") {
		t.Fatal("expected Slack-filled botColorOnly to refresh to v2")
	}
	gotNil, _ = paEng.GetBot(ctx, botNilLook.ID)
	if gotNil.Look == nil || gotNil.Look.DataURL != "https://avatars.example.test/slack-v2.png" || gotNil.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("expected botNilLook refreshed to v2 with source=slack, got %+v", gotNil.Look)
	}
	if prev, ok := rt.GetSlackSyncedBotPreviousLook(ctx, botColorOnly.ID); !ok || prev == nil || prev.Color != "brick" {
		t.Fatalf("expected previous look to survive v2 refresh, got %+v ok=%v", prev, ok)
	}

	// 4. Owner uploads a custom image on botNilLook after a Slack fill -> marker cleared, never overwritten again.
	if _, err := paEng.UpdateBot(ctx, botNilLook.ID, pa.UpdateBotRequest{
		Look: &pa.BotLook{Kind: "image", Color: "plum", DataURL: "data:image/png;base64,user-override"},
	}); err != nil {
		t.Fatalf("UpdateBot user override: %v", err)
	}
	if rt.SyncLocalBotSlackAvatar(ctx, botNilLook.ID, "https://avatars.example.test/slack-v3.png") {
		t.Fatal("user-overridden bot avatar must NEVER be overwritten by later Slack refresh")
	}
	gotNil, _ = paEng.GetBot(ctx, botNilLook.ID)
	if gotNil.Look == nil || gotNil.Look.DataURL != "data:image/png;base64,user-override" || gotNil.Look.Source != "" {
		t.Fatalf("user override lost: %+v", gotNil.Look)
	}

	// 5. Owner switches botLetterMono back to a monogram after a Slack fill -> monogram wins and stays protected across restarts.
	if _, err := paEng.UpdateBot(ctx, botLetterMono.ID, pa.UpdateBotRequest{
		Look: &pa.BotLook{Kind: "letter", Color: "rose"},
	}); err != nil {
		t.Fatalf("UpdateBot owner monogram: %v", err)
	}
	gotLetter, _ = paEng.GetBot(ctx, botLetterMono.ID)
	rt.NoteLocalBotLook(ctx, botLetterMono.ID, gotLetter.Look)
	if st, found, err := rt.state.GetSlackSyncedBotAvatarState(ctx, botLetterMono.ID); err != nil || !found || !st.Overridden || st.URL != "" || st.SourceMarked {
		t.Fatalf("expected NoteLocalBotLook to clear Slack marker immediately, got st=%+v found=%v err=%v", st, found, err)
	}
	if rt.SyncLocalBotSlackAvatar(ctx, botLetterMono.ID, "https://avatars.example.test/slack-v3.png") {
		t.Fatal("owner-chosen monogram after Slack fill must NEVER be overwritten")
	}
	gotLetter, _ = paEng.GetBot(ctx, botLetterMono.ID)
	if gotLetter.Look == nil || gotLetter.Look.Kind != "letter" || gotLetter.Look.Color != "rose" || gotLetter.Look.Source != "" {
		t.Fatalf("owner monogram lost: %+v", gotLetter.Look)
	}

	// Re-open Runtime against the same DataDir (simulating host restart) and verify
	// both owner-upload and owner-monogram overrides remain protected while still-Slack-filled
	// botColorOnly continues to refresh.
	if err := rt.Close(ctx); err != nil {
		t.Fatalf("rt.Close: %v", err)
	}
	rt2, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-local-avatar",
		PAEngine:         paEng,
	})
	if err != nil {
		t.Fatalf("NewRuntime restart: %v", err)
	}
	defer rt2.Close(ctx)

	if rt2.SyncLocalBotSlackAvatar(ctx, botNilLook.ID, "https://avatars.example.test/slack-v4.png") {
		t.Fatal("owner upload must remain protected after restart")
	}
	if rt2.SyncLocalBotSlackAvatar(ctx, botLetterMono.ID, "https://avatars.example.test/slack-v4.png") {
		t.Fatal("owner monogram must remain protected after restart")
	}
	if !rt2.SyncLocalBotSlackAvatar(ctx, botColorOnly.ID, "https://avatars.example.test/slack-v4.png") {
		t.Fatal("Slack-filled botColorOnly should still refresh after restart")
	}
	gotColor, _ = paEng.GetBot(ctx, botColorOnly.ID)
	if gotColor.Look == nil || gotColor.Look.DataURL != "https://avatars.example.test/slack-v4.png" || gotColor.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("expected botColorOnly refreshed to v4 after restart, got %+v", gotColor.Look)
	}
}

func TestSyncLocalBotSlackAvatarLegacyRound1StateUpgrades(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	paEng, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatalf("pa.NewEngine: %v", err)
	}
	bot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-legacy-r1",
		Name: "Legacy R1 Bot",
		Look: &pa.BotLook{Kind: "image", Color: "teal", DataURL: "https://avatars.example.test/r1-v1.png"},
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	rt, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-legacy-r1",
		PAEngine:         paEng,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer rt.Close(ctx)

	// Seed a round-1 plain URL string in im-v2-state.db (before source:"slack" existed).
	if err := rt.state.set(ctx, "slack_bot_avatar:"+bot.ID, "https://avatars.example.test/r1-v1.png"); err != nil {
		t.Fatalf("seed legacy state: %v", err)
	}

	// Refreshing with v2 upgrades the look to carry source:"slack".
	if !rt.SyncLocalBotSlackAvatar(ctx, bot.ID, "https://avatars.example.test/r1-v2.png") {
		t.Fatal("expected legacy round-1 Slack-filled bot to refresh and upgrade")
	}
	got, _ := paEng.GetBot(ctx, bot.ID)
	if got.Look == nil || got.Look.DataURL != "https://avatars.example.test/r1-v2.png" || got.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("unexpected upgraded look: %+v", got.Look)
	}
	// Second run with same v2 URL is idempotent.
	if rt.SyncLocalBotSlackAvatar(ctx, bot.ID, "https://avatars.example.test/r1-v2.png") {
		t.Fatal("expected idempotent no-op after upgrade")
	}
}
