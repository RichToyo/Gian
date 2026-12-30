package imv2

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func setupPastedTextTestRuntime(t *testing.T) (*Runtime, *PABridge, *ChannelDriver, chan im.BotWakeRequest) {
	t.Helper()
	ctx := context.Background()
	wakes := make(chan im.BotWakeRequest, 16)
	rt, err := NewRuntime(ctx, EitherWay(t, Options{
		DataDir:          t.TempDir(),
		StandaloneHostID: "host-paste-test",
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			wakes <- req
			phase := im.PhaseWorking
			return im.BotWakeResult{Phase: &phase}, nil
		},
	}, "bot-alpha"))
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close(context.Background()) })

	rt.RegisterLocalBot(LocalBot{
		ID:          "bot-alpha",
		MemberID:    "bot_bot-alpha",
		Handle:      "alpha",
		DisplayName: "Alpha Bot",
	})
	rt.Start(ctx)
	return rt, rt.NewPABridge(), rt.NewChannelDriver(), wakes
}

func waitWakeRequest(t *testing.T, ch <-chan im.BotWakeRequest) im.BotWakeRequest {
	t.Helper()
	select {
	case req := <-ch:
		return req
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bot wake request")
		return im.BotWakeRequest{}
	}
}

func TestPostMessagePastedTextReachesWakeAndMessagesReadAndKeepsWebCard(t *testing.T) {
	ctx := context.Background()
	rt, bridge, driver, wakes := setupPastedTextTestRuntime(t)

	conv, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatalf("OpenLocalDM: %v", err)
	}

	pastedOne := strings.Join([]string{
		"stack trace line 1: error contacting api.example.test",
		"stack trace line 2: retry budget exhausted after 3 attempts",
		"stack trace line 3: request_id=req-paste-001",
	}, "\n")
	pastedTwo := "second pasted block: config=strict\nmode=verify"

	// 1. Message with caption + two folded pastedText items.
	res1, err := bridge.PostMessage(ctx, conv.ID, pa.UnifiedIMPostRequest{
		Text: "Please inspect these logs:",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-1",
				"text":      pastedOne,
				"lineCount": 3,
				"byteSize":  len(pastedOne),
			},
			{
				"type":      "pastedText",
				"id":        "paste-2",
				"text":      pastedTwo,
				"lineCount": 2,
				"byteSize":  len(pastedTwo),
			},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage with caption+pastes: %v", err)
	}
	entryID1, _ := res1["entryId"].(string)
	if entryID1 == "" {
		t.Fatalf("expected non-empty entryId, got %+v", res1)
	}

	// Verify V2 message persisted two real text/plain attachments with exact bytes.
	storedMsg1, err := rt.Client().GetMessage(ctx, conv.ID, entryID1)
	if err != nil {
		t.Fatalf("GetMessage 1: %v", err)
	}
	if storedMsg1.Body != "Please inspect these logs:" {
		t.Fatalf("unexpected stored Body: %q", storedMsg1.Body)
	}
	if len(storedMsg1.Attachments) != 2 {
		t.Fatalf("expected 2 V2 attachments, got %+v", storedMsg1.Attachments)
	}
	for i, want := range []string{pastedOne, pastedTwo} {
		att := storedMsg1.Attachments[i]
		if !strings.HasPrefix(strings.ToLower(att.ContentType), "text/plain") {
			t.Fatalf("attachment %d content type = %q, want text/plain", i, att.ContentType)
		}
		_, rc, dErr := rt.Client().DownloadAttachment(ctx, conv.ID, att.ID)
		if dErr != nil {
			t.Fatalf("DownloadAttachment %d: %v", i, dErr)
		}
		gotBytes, _ := io.ReadAll(rc)
		_ = rc.Close()
		if string(gotBytes) != want {
			t.Fatalf("attachment %d content mismatch: got %q, want %q", i, string(gotBytes), want)
		}
	}

	// Verify Bot wake payload contains BOTH full pasted texts and materialized localFile items.
	wake1 := waitWakeRequest(t, wakes)
	if !strings.Contains(wake1.Message.Body, "Please inspect these logs:") ||
		!strings.Contains(wake1.Message.Body, pastedOne) ||
		!strings.Contains(wake1.Message.Body, pastedTwo) {
		t.Fatalf("wake body missing caption or pasted text:\n%s", wake1.Message.Body)
	}
	envelope1 := im.FormatWakeEnvelope(wake1.Conversation, wake1.Messages, wake1.CoalescedCount, 0, wake1.DeliveredAt)
	if !strings.Contains(envelope1, pastedOne) || !strings.Contains(envelope1, pastedTwo) {
		t.Fatalf("wake envelope missing pasted text:\n%s", envelope1)
	}
	if len(wake1.Items) != 2 {
		t.Fatalf("expected 2 materialized wake items, got %+v", wake1.Items)
	}
	for i, want := range []string{pastedOne, pastedTwo} {
		p, _ := wake1.Items[i]["path"].(string)
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			t.Fatalf("read wake item %d (%q): %v", i, p, rErr)
		}
		if string(raw) != want {
			t.Fatalf("wake item %d bytes mismatch: got %q, want %q", i, string(raw), want)
		}
	}

	// 2. Paste-only message (empty Text, single pastedText context item).
	pasteOnlyText := "only pasted payload:\nline A\nline B\nline C"
	res2, err := bridge.PostMessage(ctx, conv.ID, pa.UnifiedIMPostRequest{
		Text: "",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-only",
				"text":      pasteOnlyText,
				"lineCount": 4,
				"byteSize":  len(pasteOnlyText),
			},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage paste-only: %v", err)
	}
	entryID2, _ := res2["entryId"].(string)
	storedMsg2, err := rt.Client().GetMessage(ctx, conv.ID, entryID2)
	if err != nil {
		t.Fatalf("GetMessage 2: %v", err)
	}
	if storedMsg2.Body != "" {
		t.Fatalf("expected empty Body for paste-only message (no synthetic [Attachment]), got %q", storedMsg2.Body)
	}
	if len(storedMsg2.Attachments) != 1 {
		t.Fatalf("expected 1 V2 attachment for paste-only message, got %+v", storedMsg2.Attachments)
	}

	wake2 := waitWakeRequest(t, wakes)
	if !strings.Contains(wake2.Message.Body, pasteOnlyText) {
		t.Fatalf("paste-only wake body missing pasted text:\n%s", wake2.Message.Body)
	}

	// 3. Verify im.messages.read returns full pasted text for BOTH messages.
	readAny, err := driver.CallIM(ctx, "bot-alpha", "", "im.messages.read", map[string]any{
		"conversation_id": conv.ID,
		"limit":           10,
	})
	if err != nil {
		t.Fatalf("im.messages.read: %v", err)
	}
	readResp, ok := readAny.(im.BotChannelHistoryResponse)
	if !ok {
		t.Fatalf("expected im.BotChannelHistoryResponse, got %T", readAny)
	}
	byID := make(map[string]im.Message, len(readResp.Messages))
	for _, m := range readResp.Messages {
		byID[m.ID] = m
	}
	if !strings.Contains(byID[entryID1].Body, pastedOne) || !strings.Contains(byID[entryID1].Body, pastedTwo) {
		t.Fatalf("im.messages.read message 1 missing pasted text:\n%s", byID[entryID1].Body)
	}
	if !strings.Contains(byID[entryID2].Body, pasteOnlyText) {
		t.Fatalf("im.messages.read paste-only message missing pasted text:\n%s", byID[entryID2].Body)
	}

	// 4. Verify Web GetHistory keeps neat collapsible context_items cards without duplicating attachments.
	hist, err := bridge.GetHistory(ctx, conv.ID, "", 20)
	if err != nil {
		t.Fatalf("GetHistory: %v", err)
	}
	histItems, _ := hist["items"].([]map[string]any)
	histByID := make(map[string]map[string]any, len(histItems))
	for _, item := range histItems {
		if id, _ := item["id"].(string); id != "" {
			histByID[id] = item
		}
	}
	item1 := histByID[entryID1]
	if item1 == nil {
		t.Fatalf("entry %s missing from GetHistory", entryID1)
	}
	if gotCtx, _ := item1["context_items"].([]map[string]any); len(gotCtx) != 2 {
		t.Fatalf("expected 2 context_items for collapsible cards, got %#v", item1["context_items"])
	}
	if gotAtts, _ := item1["attachments"].([]map[string]any); len(gotAtts) != 0 {
		t.Fatalf("expected synthesized paste attachments deduplicated from web attachments, got %#v", gotAtts)
	}
	item2 := histByID[entryID2]
	if item2 == nil {
		t.Fatalf("entry %s missing from GetHistory", entryID2)
	}
	if txt, _ := item2["text"].(string); txt != "" {
		t.Fatalf("expected empty web text for paste-only card, got %q", txt)
	}
	if gotCtx, _ := item2["context_items"].([]map[string]any); len(gotCtx) != 1 {
		t.Fatalf("expected 1 context_item for paste-only card, got %#v", item2["context_items"])
	}

	// 5. Verify a viewer without local storedComposer state still receives the durable attachment ref.
	snap := rt.snapshot()
	if snap.state != nil {
		if err := snap.state.del(ctx, "composer:"+entryID2); err != nil {
			t.Fatalf("delete local composer state: %v", err)
		}
	}
	histNoLocal, err := bridge.GetHistory(ctx, conv.ID, "", 20)
	if err != nil {
		t.Fatalf("GetHistory without local composer: %v", err)
	}
	var foundRemoteAtts []map[string]any
	for _, item := range histNoLocal["items"].([]map[string]any) {
		if item["id"] == entryID2 {
			foundRemoteAtts, _ = item["attachments"].([]map[string]any)
		}
	}
	if len(foundRemoteAtts) != 1 || foundRemoteAtts[0]["name"] != "pasted-text-1.txt" {
		t.Fatalf("expected durable pasted-text-1.txt attachment when local composer is absent, got %#v", foundRemoteAtts)
	}
}

func TestPastedTextSizeLimitsAndLargePasteTruncation(t *testing.T) {
	ctx := context.Background()
	rt, bridge, driver, wakes := setupPastedTextTestRuntime(t)

	conv, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatalf("OpenLocalDM: %v", err)
	}

	// Build a 96 KiB UTF-8 paste (larger than maxWakeInlinePasteBytes = 64 KiB) with
	// multi-byte symbols to verify UTF-8 boundary-safe truncation.
	var sb strings.Builder
	sb.WriteString("LARGE_PASTE_START\n")
	chunk := "log line — status=ok payload=0123456789abcdef\n"
	for sb.Len() < 96*1024 {
		sb.WriteString(chunk)
	}
	sb.WriteString("LARGE_PASTE_END")
	largePaste := sb.String()

	res, err := bridge.PostMessage(ctx, conv.ID, pa.UnifiedIMPostRequest{
		Text: "Large paste attached",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-large",
				"text":      largePaste,
				"lineCount": strings.Count(largePaste, "\n") + 1,
				"byteSize":  len(largePaste),
			},
		},
	})
	if err != nil {
		t.Fatalf("PostMessage large paste: %v", err)
	}
	entryID, _ := res["entryId"].(string)

	// Full 96 KiB is persisted in V2 attachment store.
	storedMsg, err := rt.Client().GetMessage(ctx, conv.ID, entryID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if len(storedMsg.Attachments) != 1 {
		t.Fatalf("expected 1 attachment, got %+v", storedMsg.Attachments)
	}
	_, rc, err := rt.Client().DownloadAttachment(ctx, conv.ID, storedMsg.Attachments[0].ID)
	if err != nil {
		t.Fatalf("DownloadAttachment: %v", err)
	}
	gotAll, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(gotAll) != largePaste {
		t.Fatalf("stored attachment length=%d, want %d", len(gotAll), len(largePaste))
	}

	// Bot wake payload is safely bounded in Body while full file is materialized on disk.
	wake := waitWakeRequest(t, wakes)
	if !utf8.ValidString(wake.Message.Body) {
		t.Fatal("wake body is not valid UTF-8 after truncation")
	}
	if !strings.Contains(wake.Message.Body, "LARGE_PASTE_START") {
		t.Fatal("wake body missing paste prefix")
	}
	if !strings.Contains(wake.Message.Body, "truncated to") || !strings.Contains(wake.Message.Body, "full file at") {
		t.Fatalf("expected truncation notice with file path in wake body, got tail: %q", wake.Message.Body[max(0, len(wake.Message.Body)-200):])
	}
	if len(wake.Message.Body) > maxWakeInlinePasteBytes+1024 {
		t.Fatalf("wake body exceeded inline cap: len=%d", len(wake.Message.Body))
	}
	if len(wake.Items) != 1 {
		t.Fatalf("expected 1 materialized localFile item, got %+v", wake.Items)
	}
	diskPath, _ := wake.Items[0]["path"].(string)
	diskBytes, err := os.ReadFile(diskPath)
	if err != nil {
		t.Fatalf("read materialized large paste: %v", err)
	}
	if string(diskBytes) != largePaste {
		t.Fatalf("materialized file truncated unexpectedly: got %d, want %d", len(diskBytes), len(largePaste))
	}

	// im.messages.read is also safely bounded and valid UTF-8.
	readAny, err := driver.CallIM(ctx, "bot-alpha", "", "im.messages.read", map[string]any{
		"conversation_id": conv.ID,
		"limit":           10,
	})
	if err != nil {
		t.Fatalf("im.messages.read: %v", err)
	}
	readResp := readAny.(im.BotChannelHistoryResponse)
	var readBody string
	for _, m := range readResp.Messages {
		if m.ID == entryID {
			readBody = m.Body
		}
	}
	if !utf8.ValidString(readBody) {
		t.Fatal("im.messages.read body is not valid UTF-8")
	}
	if !strings.Contains(readBody, "LARGE_PASTE_START") || !strings.Contains(readBody, "truncated to") {
		t.Fatalf("im.messages.read missing prefix or truncation marker: len=%d", len(readBody))
	}
	if len(readBody) > maxReadInlinePasteBytes+1024 {
		t.Fatalf("im.messages.read body exceeded inline cap: len=%d", len(readBody))
	}

	// Oversized paste (> 25 MiB) is rejected cleanly.
	_, err = rt.uploadAttachmentBytes(ctx, conv.ID, "pasted-text-99.txt", make([]byte, maxV2AttachmentBytes+1), "text/plain")
	if !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("expected ErrInvalidArgument for >25 MiB pasted text, got %v", err)
	}

	// Sanity check helper name matcher.
	if !isPastedTextAttachment(contract.AttachmentRef{Name: "pasted-text-12345.txt", ContentType: "text/plain; charset=utf-8"}) {
		t.Fatal("expected pasted-text-12345.txt to match isPastedTextAttachment")
	}
	if isPastedTextAttachment(contract.AttachmentRef{Name: "notes.txt", ContentType: "text/plain"}) {
		t.Fatal("ordinary notes.txt must not match isPastedTextAttachment")
	}
}
