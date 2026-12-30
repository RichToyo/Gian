package pa

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOwnerApprovalInputs(t *testing.T) {
	r := approvalResponse("question", `{"inputs":[
 {"id":"yes","label":"Confirmed","type":"boolean","required":true},
 {"id":"targets","label":"Targets","type":"multi_select","required":true,"choices":[{"value":"mac","displayName":"Mac"}],"description":"private hint"}
 ],"cancelInputOptionalActions":["abort"]}`,
		`[{"optionId":"send","label":"Submit"},{"optionId":"abort","label":"Cancel"}]`)
	raw, _ := json.Marshal(r)
	if strings.Contains(string(raw), "description") || len(r.Inputs) != 2 || len(r.Choices) != 2 {
		t.Fatalf("unexpected response: %s", raw)
	}
	for _, test := range []struct {
		option, inputs string
		valid          bool
	}{
		{"send", `{"yes":false,"targets":["mac"]}`, true},
		{"send", `{"yes":"true","targets":["mac"]}`, false},
		{"send", `{"yes":true,"targets":["other"]}`, false},
		{"send", `{"yes":true}`, false},
		{"abort", `{}`, true},
		{"fake", `{}`, false},
	} {
		p := answerParams{OptionID: test.option}
		if err := json.Unmarshal([]byte(test.inputs), &p.Inputs); err != nil {
			t.Fatal(err)
		}
		c, ok := p.choice(r)
		if ok != test.valid || (ok && c.Kind != "native") || (test.option == "abort" && c.Decision != "decline") {
			t.Errorf("%+v: got %v, %v", test, c, ok)
		}
	}
}

func TestOwnerApprovalChoices(t *testing.T) {
	for _, tt := range []struct{ category, subject, native, want string }{
		{"command", "{}", "[]", "allow_once,decline"},
		{"command", `{"scopeOptions":["session"]}`, "[]", "allow_once,allow_session,decline"},
		{"command", "{}", `[{"optionId":"one","kind":"allow_once"},{"optionId":"two","kind":"allow_always"},{"optionId":"three","kind":"reject_once"}]`, "allow_once,allow_session,decline"},
		{"exit_plan_mode", `{"planActions":["accept_with_auto","accept_with_ask","keep_planning"]}`, "[]", "accept_with_auto,accept_with_ask,keep_planning"},
		{"question", "{}", "[]", ""},
		{"question", `{"questions":[{"question":"Pick","multiSelect":false,"options":[{"label":"A"}]}]}`, "[]", "allow_once,decline"},
	} {
		response := approvalResponse(tt.category, tt.subject, tt.native)
		var got []string
		for _, c := range response.Choices {
			got = append(got, c.Decision)
		}
		if strings.Join(got, ",") != tt.want {
			t.Errorf("%+v: got %v", tt, got)
		}
	}
}

func TestStrictOwnerAnswer(t *testing.T) {
	valid := `{"idempotency_key":"k","params":{"occurrenceId":"o","target":{"kind":"channel_entry","channelId":"c","epoch":"e","rootId":"r","entryId":"o"},"optionId":"x","inputs":{}}}`
	for _, tt := range []struct {
		from, to string
		ok       bool
	}{
		{"", "", true}, {"inputs", "Inputs", false}, {"{}", "null", false}, {"channel_entry", "ask", false},
		{`"epoch":"e"`, `"epoch":"e","epoch":"e"`, false},
		{`"optionId"`, `"other":true,"optionId"`, false},
		{`"occurrenceId":"o"`, `"occurrenceId":"p"`, false},
	} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(strings.Replace(valid, tt.from, tt.to, 1)))
		r.SetPathValue("occurrenceId", "o")
		var a decisionAnswer
		if a.decode(r) != tt.ok {
			t.Errorf("unexpected result for %v", tt)
		}
	}
}

func TestChatTimestampWindow(t *testing.T) {
	items := []map[string]any{{"id": "a", "createdAt": int64(1)}, {"id": "b", "createdAt": int64(8)}, {"id": "c", "createdAt": int64(20)}}
	for _, tt := range []struct {
		at           int64
		id           string
		older, newer any
	}{
		{0, "a", nil, "b"}, {2, "b", "b", "c"}, {8, "b", "b", "c"}, {30, "c", "c", nil},
	} {
		page := map[string]any{}
		got := windowAt(page, items, tt.at, 1)
		if got[0]["id"] != tt.id || page["nextCursor"] != tt.older || page["newerCursor"] != tt.newer {
			t.Errorf("at %d: %v %v", tt.at, got, page)
		}
	}
}

func TestOwnerNativeApprovalDecisions(t *testing.T) {
	for _, tc := range []struct{ id, kind, style, want string }{
		{"rejected", "other", "", "decline"},
		{"opt-2", "opt-2", "danger", "decline"},
		{"opt-2", "reject_always", "primary", "decline"},
		{"opt-2", "allow_once", "danger", "allow_once"},
		{"opt-3", "allow_session", "primary", "allow_session"},
		{"approve_always", "other", "", "allow_session"},
		{"approve_always", "reject_once", "", "decline"},
		{"approved", "other", "danger", "allow_once"},
		{"dismiss", "other", "", "decline"},
		{"keep_planning", "", "", "decline"},
		{"acceptForSession", "", "", "allow_session"},
		{"submit", "", "primary", "allow_once"},
		{"abort", "", "secondary", "decline"},
	} {
		raw, err := json.Marshal([]map[string]string{{"optionId": tc.id, "kind": tc.kind, "style": tc.style}})
		if err != nil {
			t.Fatal(err)
		}
		got := approvalResponse("command", `{"cancelInputOptionalActions":["abort"]}`, string(raw)).Choices
		if len(got) != 1 || got[0].OptionID != tc.id || got[0].Decision != tc.want {
			t.Errorf("%+v: got %+v", tc, got)
		}
	}
}
