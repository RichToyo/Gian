package paprompt_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

func TestDelegateExampleUsesWriteEnvelope(t *testing.T) {
	_, example, ok := strings.Cut(paprompt.PACallHints, "Example: ")
	line, _, _ := strings.Cut(example, "\n")
	var args struct {
		Method string
		Params map[string]string
		Key    string `json:"idempotency_key"`
	}
	if !ok || json.Unmarshal([]byte(line), &args) != nil || args.Method != "pa.delegate" || args.Key == "" {
		t.Fatalf("invalid one-line delegate example: %s", line)
	}
	for _, field := range []string{"difficulty", "title", "spec", "reason"} {
		if args.Params[field] == "" {
			t.Errorf("missing params.%s", field)
		}
	}
	if _, nested := args.Params["idempotency_key"]; nested {
		t.Error("example must use only the top-level key")
	}
}
