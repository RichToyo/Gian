package agentlaunch

import "testing"

// A value may start with a dash. Saved ones started before, and are checked
// again at every start of a session.
func TestLaunchValueThatStartsWithADash(t *testing.T) {
	for _, args := range [][]string{
		{"--append-system-prompt", "- Be brief"},
		{"--append-system-prompt=- Be brief"},
		{"--append-system-prompt", "--unknown words"},
	} {
		if got := ValidateLaunchConfig("claude", args, nil, nil); !got.Valid {
			t.Fatalf("refused %q: %+v", args, got.Errors)
		}
	}
	for _, args := range [][]string{
		{"--append-system-prompt"},
		{"--append-system-prompt", " "},
		{"--append-system-prompt", "--max-turns", "2"},
		{"--append-system-prompt", "--max-turns=2"},
	} {
		got := ValidateLaunchConfig("claude", args, nil, nil)
		if got.Valid || got.Errors[0].Code != "MISSING_ARG_VALUE" || got.Errors[0].Token != "--append-system-prompt" {
			t.Fatalf("took %q: %+v", args, got)
		}
	}
	if got := ValidateLaunchConfig("claude", []string{"--append-system-prompt="}, nil, nil); got.Valid || got.Errors[0].Token == "" {
		t.Fatalf("an empty value names no argument: %+v", got)
	}
}
