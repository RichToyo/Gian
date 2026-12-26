package agentlaunch

import (
	"strings"
	"testing"
)

func TestSeparateArgumentValueLimit(t *testing.T) {
	value := strings.Repeat("a", MaxCustomArgBytes)
	check := func(v string) ValidationResult {
		return ValidateLaunchConfig("claude", []string{"--append-system-prompt", v}, nil, nil)
	}
	if !check(value).Valid {
		t.Fatal("rejected a value at the argument limit")
	}
	got := check(value + "a")
	if got.Valid || len(got.Errors) != 1 || got.Errors[0].Code != "INVALID_ARG" || got.Errors[0].Index == nil || *got.Errors[0].Index != 1 {
		t.Fatal("oversized separate value was not rejected at index 1")
	}
}
