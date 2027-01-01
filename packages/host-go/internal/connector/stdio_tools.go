package connector

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"
)

// StdioTool is a native MCP tool on the shared loopback endpoint.
// The original, untrusted tool name never selects a Host method.
type StdioTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema"`
	original    string
}

// StdioPrefix reserves space for provider MCP namespaces. The complete public
// name is at most 48 ASCII bytes, including both identity digests.
func StdioPrefix(id string) string {
	return "stdio_" + sha256Hex(id)[:12] + "_"
}

var unsafeToolChars = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func (p *stdioProcess) publicTools(id string) []StdioTool {
	out := make([]StdioTool, 0, len(p.tools))
	seen := map[string]bool{}
	prefix := StdioPrefix(id)
	for _, tool := range p.tools {
		if p.hasSecret(tool.Name) {
			continue
		}
		label := unsafeToolChars.ReplaceAllString(tool.Name, "_")
		name := prefix + label[:min(16, len(label))] + "_" + sha256Hex(tool.Name)[:12]
		if seen[name] {
			continue
		}
		schema := tool.InputSchema
		if len(schema) == 0 {
			schema = json.RawMessage(`{"type":"object"}`)
		}
		var object map[string]json.RawMessage
		if json.Unmarshal(schema, &object) != nil || object == nil || p.containsSecret(schema) {
			continue
		}
		seen[name] = true
		description := tool.Description
		if p.hasSecret(description) {
			description = blanked
		}
		out = append(out, StdioTool{Name: name, Description: description, InputSchema: schema, original: tool.Name})
	}
	return out
}

func (p *stdioProcess) hasSecret(s string) bool {
	for _, v := range p.secrets {
		if strings.Contains(s, v) {
			return true
		}
	}
	return false
}

// Inspect decoded tokens as well as raw bytes so JSON escapes and object
// keys cannot hide a reflected credential. Never partially rewrite schemas
// or structured results: redact the entire affected result instead.
func (p *stdioProcess) containsSecret(raw json.RawMessage) bool {
	if len(p.secrets) == 0 {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	for {
		t, err := d.Token()
		if err == io.EOF {
			return false
		}
		if err != nil {
			return true
		}
		switch t.(type) {
		case string, json.Number:
			if p.hasSecret(fmt.Sprint(t)) {
				return true
			}
		}
	}
}

func (p *stdioProcess) publicResult(raw json.RawMessage) (json.RawMessage, error) {
	var result struct {
		Content []json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &result) != nil || result.Content == nil {
		return nil, errInvalidReply
	}
	if p.containsSecret(raw) {
		return json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Connector result contained a secret and was withheld"}]}`), nil
	}
	return raw, nil
}
