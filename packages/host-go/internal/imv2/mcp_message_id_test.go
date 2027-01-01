package imv2

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestNormalizeEnvelopeMessageID(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: ""},
		{name: "whitespace only", in: "   \t\n ", want: ""},
		{name: "bare id", in: "m_12345", want: "m_12345"},
		{name: "bare id with whitespace", in: "  m_12345  ", want: "m_12345"},
		{name: "msg prefix", in: "msg:m_12345", want: "m_12345"},
		{name: "msg prefix with surrounding whitespace", in: "  msg:m_12345  ", want: "m_12345"},
		{name: "msg prefix with inner whitespace", in: "msg:  m_12345 ", want: "m_12345"},
		{name: "root prefix", in: "root:m_12345", want: "m_12345"},
		{name: "root prefix with surrounding whitespace", in: "  root:m_12345  ", want: "m_12345"},
		{name: "bare msg prefix fails closed", in: "msg:", want: "msg:"},
		{name: "bare msg prefix with spaces fails closed", in: "  msg:   ", want: "msg:"},
		{name: "bare root prefix fails closed", in: "root:", want: "root:"},
		{name: "bare root prefix with spaces fails closed", in: "  root:   ", want: "root:"},
		{name: "double msg prefix strips only once", in: "msg:msg:m_12345", want: "msg:m_12345"},
		{name: "root then msg prefix strips only once", in: "root:msg:m_12345", want: "msg:m_12345"},
		{name: "non-leading msg prefix untouched", in: "conv:msg:m_12345", want: "conv:msg:m_12345"},
		{name: "uppercase prefix untouched", in: "MSG:m_12345", want: "MSG:m_12345"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizeEnvelopeMessageID(tc.in); got != tc.want {
				t.Fatalf("normalizeEnvelopeMessageID(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestMCPCallSendNormalizesEnvelopeRootID(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	base := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)

	rootID := f.send("thread starter", "", base)
	replyID := f.send("existing reply", rootID, base.Add(time.Minute))

	sendCall := func(rootParam string, text string) (map[string]any, error) {
		params := map[string]any{
			"conversation_id": f.conv,
			"text":            text,
		}
		if rootParam != "<omit>" {
			params["root_id"] = rootParam
		}
		out, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.send", params)
		if err != nil {
			return nil, err
		}
		return out.(map[string]any), nil
	}

	wireRootID := func(t *testing.T, res map[string]any) string {
		t.Helper()
		msg, ok := res["message"].(WireMessage)
		if !ok {
			t.Fatalf("expected WireMessage in send response, got %T", res["message"])
		}
		if msg.RootID == nil {
			return ""
		}
		return *msg.RootID
	}

	t.Run("msg prefix replies in thread", func(t *testing.T) {
		res, err := sendCall("msg:"+rootID, "reply with msg prefix")
		if err != nil {
			t.Fatalf("CallIM send with msg: prefix: %v", err)
		}
		if got := wireRootID(t, res); got != rootID {
			t.Fatalf("root_id = %q, want %q", got, rootID)
		}
	})

	t.Run("root prefix replies in thread", func(t *testing.T) {
		res, err := sendCall("root:"+rootID, "reply with root prefix")
		if err != nil {
			t.Fatalf("CallIM send with root: prefix: %v", err)
		}
		if got := wireRootID(t, res); got != rootID {
			t.Fatalf("root_id = %q, want %q", got, rootID)
		}
	})

	t.Run("msg prefix on nested reply resolves to thread root", func(t *testing.T) {
		res, err := sendCall("msg:"+replyID, "reply targeting nested reply with msg prefix")
		if err != nil {
			t.Fatalf("CallIM send with msg:<reply>: %v", err)
		}
		if got := wireRootID(t, res); got != rootID {
			t.Fatalf("root_id = %q, want %q", got, rootID)
		}
	})

	t.Run("bare valid root_id continues working unchanged", func(t *testing.T) {
		res, err := sendCall(rootID, "reply with bare root id")
		if err != nil {
			t.Fatalf("CallIM send with bare root_id: %v", err)
		}
		if got := wireRootID(t, res); got != rootID {
			t.Fatalf("root_id = %q, want %q", got, rootID)
		}
	})

	t.Run("empty root_id sends top-level message unchanged", func(t *testing.T) {
		res, err := sendCall("", "top-level with empty root_id")
		if err != nil {
			t.Fatalf("CallIM send with empty root_id: %v", err)
		}
		if got := wireRootID(t, res); got != "" {
			t.Fatalf("root_id = %q, want empty for top-level message", got)
		}
	})

	timelineBefore := len(f.read(pa.ChannelReadRequest{Limit: 50}).Messages)

	failClosedCases := []struct {
		name      string
		rootParam string
	}{
		{name: "bare msg prefix", rootParam: "msg:"},
		{name: "bare msg prefix with whitespace", rootParam: "  msg:   "},
		{name: "bare root prefix", rootParam: "root:"},
		{name: "bare root prefix with whitespace", rootParam: "  root:   "},
		{name: "missing id with msg prefix", rootParam: "msg:does-not-exist"},
		{name: "missing bare id", rootParam: "does-not-exist"},
		{name: "double msg prefix fails closed", rootParam: "msg:msg:" + rootID},
	}

	for _, tc := range failClosedCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := sendCall(tc.rootParam, "should fail closed"); !errors.Is(err, pa.ErrNotFound) {
				t.Fatalf("CallIM send root_id=%q err = %v, want %v", tc.rootParam, err, pa.ErrNotFound)
			}
		})
	}

	if got := len(f.read(pa.ChannelReadRequest{Limit: 50}).Messages); got != timelineBefore {
		t.Fatalf("fail-closed sends leaked top-level messages: timeline count %d, want %d", got, timelineBefore)
	}
}

func TestMCPMessageIDNormalizationAcrossEntrypoints(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	base := time.Date(2026, 6, 1, 11, 0, 0, 0, time.UTC)

	m1 := f.send("first", "", base)
	m2 := f.send("second", "", base.Add(time.Minute))
	m3 := f.send("third", "", base.Add(2*time.Minute))
	r1 := f.send("thread reply", m1, base.Add(3*time.Minute))

	t.Run("ReadChannel and im.messages.read normalize root_id, cursor, and around", func(t *testing.T) {
		for _, rootParam := range []string{"msg:" + m1, "root:" + m1} {
			raw, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.read", map[string]any{
				"conversation_id": f.conv,
				"root_id":         rootParam,
				"limit":           10,
			})
			if err != nil {
				t.Fatalf("im.messages.read root_id=%q: %v", rootParam, err)
			}
			resp := raw.(im.BotChannelHistoryResponse)
			wantBodies(t, bodies(resp.Messages), []string{"first", "thread reply"})
		}

		for _, cursorParam := range []string{"msg:" + m3, "root:" + m3} {
			resp := f.read(pa.ChannelReadRequest{Cursor: cursorParam, Limit: 2})
			wantBodies(t, bodies(resp.Messages), []string{"first", "second"})
		}

		for _, aroundParam := range []string{"msg:" + m2, "root:" + m2} {
			resp := f.read(pa.ChannelReadRequest{Around: aroundParam, Limit: 1})
			wantBodies(t, bodies(resp.Messages), []string{"second"})
		}

		if _, err := f.driver.ReadChannel(ctx, pa.ChannelReadRequest{
			BotID: "bot-alpha", ChannelID: f.conv, Cursor: "msg:", Limit: 2,
		}); !errors.Is(err, pa.ErrInvalidArgument) {
			t.Fatalf("ReadChannel cursor=%q err = %v, want %v", "msg:", err, pa.ErrInvalidArgument)
		}
	})

	t.Run("im.messages.manage normalizes message_id and fails closed on bare prefix", func(t *testing.T) {
		for _, target := range []string{"msg:" + m1, "root:" + m1} {
			if _, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.manage", map[string]any{
				"conversation_id": f.conv,
				"message_id":      target,
				"action":          "react",
				"emoji":           "👍",
				"present":         true,
			}); err != nil {
				t.Fatalf("im.messages.manage react message_id=%q: %v", target, err)
			}
		}

		sentRaw, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.send", map[string]any{
			"conversation_id": f.conv,
			"text":            "bot original",
		})
		if err != nil {
			t.Fatalf("CallIM send bot message: %v", err)
		}
		botMsgID := sentRaw.(map[string]any)["message"].(WireMessage).ID

		editRaw, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.manage", map[string]any{
			"conversation_id": f.conv,
			"message_id":      "msg:" + botMsgID,
			"action":          "edit",
			"text":            "bot edited",
		})
		if err != nil {
			t.Fatalf("im.messages.manage edit with msg: prefix: %v", err)
		}
		if got := editRaw.(map[string]any)["message"].(WireMessage).Body; got != "bot edited" {
			t.Fatalf("edited body = %q, want %q", got, "bot edited")
		}

		for _, bad := range []string{"msg:", "root:"} {
			if _, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.manage", map[string]any{
				"conversation_id": f.conv,
				"message_id":      bad,
				"action":          "react",
				"emoji":           "👍",
				"present":         true,
			}); !errors.Is(err, pa.ErrNotFound) {
				t.Fatalf("im.messages.manage react message_id=%q err = %v, want %v", bad, err, pa.ErrNotFound)
			}
		}
	})

	t.Run("ReactEntry and ReplyChannel normalize prefixes and fail closed", func(t *testing.T) {
		for _, target := range []string{"msg:" + m2, "root:" + m2} {
			if _, err := f.driver.ReactEntry(ctx, pa.ChannelReactRequest{
				BotID: "bot-alpha", EntryID: target, Emoji: "👀", Present: true,
			}); err != nil {
				t.Fatalf("ReactEntry entry_id=%q: %v", target, err)
			}
		}
		if _, err := f.driver.ReactEntry(ctx, pa.ChannelReactRequest{
			BotID: "bot-alpha", EntryID: "msg:", Emoji: "👀", Present: true,
		}); !errors.Is(err, pa.ErrNotFound) {
			t.Fatalf("ReactEntry bare prefix err = %v, want %v", err, pa.ErrNotFound)
		}

		for _, target := range []string{"msg:" + m1, "root:" + m1} {
			res, err := f.driver.ReplyChannel(ctx, pa.ChannelReplyRequest{
				BotID: "bot-alpha", RootID: target, Text: "reply via ReplyChannel",
			})
			if err != nil {
				t.Fatalf("ReplyChannel root_id=%q: %v", target, err)
			}
			gotMsg := res.(map[string]any)["message"].(WireMessage)
			if gotMsg.RootID == nil || *gotMsg.RootID != m1 {
				t.Fatalf("ReplyChannel root_id = %v, want %q", gotMsg.RootID, m1)
			}
		}
		if _, err := f.driver.ReplyChannel(ctx, pa.ChannelReplyRequest{
			BotID: "bot-alpha", RootID: "root:", Text: "should fail closed",
		}); !errors.Is(err, pa.ErrNotFound) {
			t.Fatalf("ReplyChannel bare prefix err = %v, want %v", err, pa.ErrNotFound)
		}
	})

	t.Run("VerifyBotMessageMembership and CheckChannelEntryOwnership normalize prefixes", func(t *testing.T) {
		for _, target := range []string{"msg:" + m1, "root:" + m1} {
			if err := f.driver.VerifyBotMessageMembership(ctx, "bot-alpha", target); err != nil {
				t.Fatalf("VerifyBotMessageMembership(%q): %v", target, err)
			}
		}
		if err := f.driver.VerifyBotMessageMembership(ctx, "bot-alpha", "msg:"); err == nil {
			t.Fatal("VerifyBotMessageMembership(\"msg:\") succeeded, want error")
		}

		origin := pa.TurnOrigin{ChannelID: f.conv, RootID: m1}
		for _, target := range []string{"msg:" + r1, "root:" + m1} {
			found, owns, err := f.driver.CheckChannelEntryOwnership(ctx, "bot-alpha", target, origin)
			if err != nil || !found || !owns {
				t.Fatalf("CheckChannelEntryOwnership(%q) = (%v, %v, %v), want (true, true, nil)", target, found, owns, err)
			}
		}
		found, owns, err := f.driver.CheckChannelEntryOwnership(ctx, "bot-alpha", "msg:", origin)
		if err != nil || found || owns {
			t.Fatalf("CheckChannelEntryOwnership(\"msg:\") = (%v, %v, %v), want (false, false, nil)", found, owns, err)
		}
	})
}
