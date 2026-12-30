package mcp

import (
	"slices"
	"testing"
)

func TestAutoPAKeyTuple(t *testing.T) {
	seen := map[string]bool{}
	for _, ids := range [][3]string{{"s", "t", "c"}, {"S", "t", "c"}, {"s", "T", "c"}, {"s", "t", "C"}, {"", "t", "c"}, {"s", "", "c"}, {"s", "t", ""}, {"", "", ""}, {"a:b", "c", "d"}, {"a", "b:c", "d"}} {
		key := autoPAKey(ids[0], ids[1], ids[2])
		if len(key) < 1 || len(key) > 256 || seen[key] || key != autoPAKey(ids[0], ids[1], ids[2]) {
			t.Fatalf("unstable or colliding key for %q", ids)
		}
		seen[key] = true
	}
}

func TestPAActionGrantsAndSchemas(t *testing.T) {
	for _, tool := range paTools {
		if _, ok := tool.definition(Actor{}); ok {
			t.Errorf("ungranted %s", tool.name)
		}
		for _, r := range tool.routes {
			def, ok := tool.definition(Actor{Grants: []string{r.method}})
			if !ok {
				t.Fatal(r.method)
			}
			if err := ValidatePortableSchema(def.Name, def.InputSchema); err != nil {
				t.Fatal(err)
			}
			if r.action != "" {
				props := def.InputSchema["properties"].(map[string]any)
				actions := schemaStrSlice(props["action"].(map[string]any)["enum"])
				if !slices.Equal(actions, []string{r.action}) {
					t.Fatalf("%s: %v", r.method, actions)
				}
			}
			if got, err := tool.target(map[string]any{"action": r.action}); err != nil || got != r.method {
				t.Fatalf("route %s: %s %v", tool.name, got, err)
			}
		}
	}
}
