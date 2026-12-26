package connector

import "testing"

func TestOnlyValuesThatCanBeSecretsAreBlanked(t *testing.T) {
	for value, want := range map[string]bool{
		"":                                  false,
		"log":                               false,
		"en_US":                             false,
		"8080":                              false,
		"production":                        false,
		"123456789012345":                   false,
		"k3y-0f-8":                          true,
		"correct-horse-battery":             true,
		"abcdefghijklmnopqrstuvwxyz":        true,
		"1234567890123456":                  true,
		"http://service.example.test/?k=v1": true,
	} {
		if canBeSecret(value) != want {
			t.Errorf("canBeSecret(%q) = %v", value, !want)
		}
	}

	// One secret is the start of another: nothing of the longer one stays.
	got := publicTools([]ToolSummary{{Name: "list-items", Description: "Lists items with first-secret-and-more"}},
		"items", "first-secret", "first-secret-and-more")
	if got[0].Name != "list-items" || got[0].Description != "Lists items with "+blanked {
		t.Fatalf("%+v", got)
	}
}
