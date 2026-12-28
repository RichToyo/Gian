package imv2

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestDraftRevisionAcrossWindows(t *testing.T) {
	rt, _, _, _ := setupPastedTextTestRuntime(t)
	room, _, err := rt.OpenLocalDM(t.Context(), "bot-alpha")
	if err != nil {
		t.Fatal(err)
	}
	type response struct {
		Revision int64
		Drafts   []im.Draft
		Draft    *im.Draft
		status   int
	}
	put := func(text, condition string) response {
		payload := fmt.Sprintf(`{"conversation_id":%q,"body":%q%s}`, room.ID, text, condition)
		req := httptest.NewRequest("PUT", "/api/im/drafts", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		rt.handleSaveDraft(rec, req)
		result := response{status: rec.Code}
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Error(err)
		}
		return result
	}
	for i, cond := range []string{`,"expected_revision":0`, `,"revision":1`, ""} {
		got := put("version", cond)
		if got.status != 200 || got.Revision != int64(i+1) || len(got.Drafts) != 1 || got.Drafts[0].Revision != got.Revision {
			t.Fatalf("write %d: %+v", i, got)
		}
	}
	results := make(chan response, 2)
	for _, text := range []string{"first", "second"} {
		go func() { results <- put(text, `,"expected_revision":3`) }()
	}
	a, b := <-results, <-results
	if a.status == 409 {
		a, b = b, a
	}
	if a.status != 200 || a.Revision != 4 || b.status != 409 || b.Revision != 4 || b.Draft == nil || b.Draft.Revision != 4 || len(a.Drafts) != 1 || b.Draft.Body != a.Drafts[0].Body {
		t.Fatalf("expected one winner and one conflict: %+v %+v", a, b)
	}
	rows, err := rt.listAllDrafts(t.Context(), room.ID)
	if err != nil || len(rows) != 1 || rows[0].Revision != 4 || rows[0].Body != b.Draft.Body {
		t.Fatalf("list: %+v %v", rows, err)
	}
	if got := put("", `,"expected_revision":4`); got.status != 200 || len(got.Drafts) != 0 || got.Revision != 5 {
		t.Fatalf("clear: %+v", got)
	}
	if got := put("again", `,"expected_revision":0`); got.status != 200 || got.Revision != 6 {
		t.Fatalf("recreated draft: %+v", got)
	}
}
