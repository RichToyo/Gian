package pafront

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestGrants(t *testing.T) {
	answer := []string{"pa_front_respond", "pa.status", "pa.search", "pa.memory.read", "pa.memory.list", "im.messages.read", "im.messages.search", "im.conversations.list", "schedule.list", "schedule.get"}
	for mode, want := range map[Mode][]string{ModeAck: answer[:1], ModeAnswer: nil, "off": nil, "admin": nil, "": nil} {
		got := FrontGrants(mode)
		if !slices.Equal(got, want) {
			t.Fatalf("%q: %v", mode, got)
		}
		for i := range got {
			got[i] = "pa.delegate"
		}
		if !slices.Equal(FrontGrants(mode), want) {
			t.Fatal("shared grant list")
		}
	}
}

func TestResponses(t *testing.T) {
	for _, tc := range []struct {
		mode     Mode
		response Response
		want     error
	}{
		{ModeAck, Response{Kind: "ack", Text: strings.Repeat("é", 280)}, nil},
		{ModeAck, Response{Kind: "ack", Text: strings.Repeat("é", 281)}, ErrInvalid},
		{ModeAck, Response{Kind: "answer", Text: "a"}, ErrDenied},
		{ModeAck, Response{Kind: "handoff", Reason: "unsure"}, ErrDenied},
		{ModeAck, Response{Kind: "ack", Text: " "}, ErrInvalid},
		{ModeAnswer, Response{Kind: "ack", Text: "x"}, ErrDenied},
		{ModeAnswer, Response{Kind: "answer", Text: strings.Repeat("é", 1500)}, nil},
		{ModeAnswer, Response{Kind: "answer", Text: strings.Repeat("é", 1501)}, ErrInvalid},
		{ModeAnswer, Response{Kind: "answer", Text: "\xff"}, ErrInvalid},
		{ModeAnswer, Response{Kind: "answer", Text: "x", Brief: "y"}, ErrInvalid},
		{ModeAnswer, Response{Kind: "handoff", Reason: "unsure", Brief: strings.Repeat("é", 1000)}, nil},
		{ModeAnswer, Response{Kind: "handoff", Reason: "needs_change", Brief: strings.Repeat("é", 1001)}, ErrInvalid},
		{ModeAnswer, Response{Kind: "handoff", Reason: "other"}, ErrInvalid},
		{ModeAnswer, Response{Kind: "exec"}, ErrDenied},
		{"admin", Response{Kind: "answer", Text: "x"}, ErrDenied},
	} {
		if err := tc.response.validate(tc.mode); !errors.Is(err, tc.want) {
			t.Errorf("%s %s: %v, want %v", tc.mode, tc.response.Kind, err, tc.want)
		}
	}
}

func TestBypass(t *testing.T) {
	for _, in := range []Input{{HasAttachments: true}, {OpenQuestion: true}, {AwaitingReply: true}, {Text: "  /do"}, {Text: " a ```go"}, {Text: "code~~~"}, {Text: " STOP\n"}, {Text: strings.Repeat("é", 1501)}} {
		if !ShouldBypassAnswer(in) {
			t.Errorf("missed %.30q", in.Text)
		}
	}
	for _, text := range []string{"stop it", "what / now?", "a `b`", strings.Repeat("é", 1500)} {
		if ShouldBypassAnswer(Input{Text: text}) {
			t.Errorf("unexpected bypass: %.30q", text)
		}
	}
}

func eligible() Scope {
	bot := contract.Actor{Kind: contract.Bot, ID: "im-b", HostID: "host"}
	return Scope{Local: true, HostID: "host", OwnerID: "me", Assistant: bot,
		Conversation: contract.Conversation{ID: "c", Kind: contract.DM},
		Members:      []contract.Member{{Actor: contract.Actor{Kind: contract.Human, ID: "me"}}, {Actor: bot, HostID: "host"}}}
}

func TestScope(t *testing.T) {
	r := parequest.Request{Owner: true, BotID: "b", ConversationID: "c"}
	s := eligible()
	if !CheckScope(r, s) {
		t.Fatal("owner DM")
	}
	s.SlackID, s.OwnerDMID = "D1", "D1"
	if !CheckScope(r, s) {
		t.Fatal("owner Slack DM")
	}
	s.Conversation.Kind = contract.Channel
	if CheckScope(r, s) {
		t.Fatal("linked channel")
	}
	s.SlackID = "C1"
	if CheckScope(r, s) {
		t.Fatal("unverified Slack channel")
	}
	s.SlackSolo = true
	if !CheckScope(r, s) {
		t.Fatal("verified private Slack channel")
	}
	s.SlackID, s.SlackSolo = "", false
	slices.Reverse(s.Members)
	if !CheckScope(r, s) {
		t.Fatal("solo channel")
	}
	for name, change := range map[string]func(*Scope){
		"remote":         func(s *Scope) { s.Local = false },
		"discoverable":   func(s *Scope) { s.Conversation.Kind = contract.Channel; s.Conversation.Discoverable = true },
		"archived":       func(s *Scope) { s.Conversation.Archived = true },
		"unknown":        func(s *Scope) { s.Conversation.Kind = "public" },
		"different":      func(s *Scope) { s.Conversation.ID = "other" },
		"unreadable":     func(s *Scope) { s.Members = nil },
		"unknown member": func(s *Scope) { s.Members[0].Actor.Kind = contract.System },
		"other human":    func(s *Scope) { s.Members[0].Actor.ID = "other" },
		"other bot":      func(s *Scope) { s.Members[1].Actor.ID = "other" },
		"foreign host":   func(s *Scope) { s.Members[1].HostID = "other" },
		"missing host":   func(s *Scope) { s.Members[1].Actor.HostID = "" },
		"foreign DM":     func(s *Scope) { s.SlackID = "D2"; s.OwnerDMID = "D1" },
		"blank":          func(s *Scope) { s.OwnerID = ""; s.Members[0].Actor.ID = "" },
	} {
		s := eligible()
		change(&s)
		if CheckScope(r, s) {
			t.Error(name)
		}
	}
	r.Owner = false
	if CheckScope(r, eligible()) {
		t.Fatal("non-owner")
	}
	r.Remote, r.Owner = true, true
	if CheckScope(r, eligible()) {
		t.Fatal("remote request")
	}
}

func TestLimitJSON(t *testing.T) {
	for _, bad := range []string{"", "[1", "\"\xff\"", "1 2"} {
		if _, err := LimitJSON([]byte(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	small := []byte("\"" + strings.Repeat("é", 3998) + "\"")
	if got, err := LimitJSON(small); err != nil || !bytes.Equal(got, small) {
		t.Fatal("changed boundary result")
	}
	for _, part := range []string{"é", "𝄞", "\n\t\"\\", "<>&", "a\x00b"} {
		raw, _ := json.Marshal(map[string]string{"body": strings.Repeat(part, 5000)})
		got, err := LimitJSON(raw)
		if err != nil || !utf8.Valid(got) || !json.Valid(got) || utf8.RuneCount(got) > 4000 {
			t.Fatalf("%q: %v (%d)", part, err, utf8.RuneCount(got))
		}
		var preview struct {
			Truncated bool
			Preview   string
		}
		if json.Unmarshal(got, &preview) != nil || !preview.Truncated || len(preview.Preview) == 0 || !bytes.HasPrefix(raw, []byte(preview.Preview)) {
			t.Fatalf("bad preview for %q", part)
		}
	}
}
