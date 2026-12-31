package mcp

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
)

// FrontToken generates a single-turn S1 front bearer token in the canonical
// gian_mcp_v1.<uuid>.<43-char base64url> format required by strict MCP relays.
// It fails closed and returns any token generation error upward.
func FrontToken() (string, error) {
	tok, err := generateMCPToken(uuid.NewString())
	if err != nil {
		return "", err
	}
	if tok == "" {
		return "", errors.New("mcp: generated empty front token")
	}
	return tok, nil
}

// FrontHandler is a single-turn endpoint, not a credential for the normal
// dispatcher. It has no generic gian_call, connectors or session grants.
func FrontHandler(host, bearer string, call func(string, json.RawMessage) (json.RawMessage, error)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		_, browser := r.Header["Origin"]
		if r.Method != "POST" || r.URL.Path != "/internal/mcp" || r.Host != host || browser || media != "application/json" ||
			subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte(bearer)) != 1 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var req struct {
			Version string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Params  struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			} `json:"params"`
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16384))
		if err != nil || json.Unmarshal(raw, &req) != nil || req.Version != "2.0" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if req.Method == "notifications/initialized" {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if _, valid := parseValidJSONRPCID(req.ID); !valid {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch req.Method {
		case "initialize":
			writeJSONRPCResult(w, req.ID, map[string]any{"protocolVersion": MCPProtocolVersion,
				"serverInfo":   map[string]string{"name": pafront.Role, "version": "0.8.7"},
				"capabilities": map[string]any{"tools": map[string]any{}}})
		case "ping":
			writeJSONRPCResult(w, req.ID, map[string]any{})
		case "tools/list":
			tool := map[string]any{"name": pafront.RespondMethod, "description": "Acknowledge the owner's message once.",
				"annotations": ToolAnnotations{ReadOnlyHint: false, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: false},
				"inputSchema": map[string]any{"type": "object", "additionalProperties": false, "required": []string{"kind", "text"},
					"properties": map[string]any{"kind": map[string]any{"type": "string", "enum": []string{"ack"}},
						"text": map[string]any{"type": "string", "minLength": 1, "maxLength": 280}}}}
			writeJSONRPCResult(w, req.ID, map[string]any{"tools": []any{tool}})
		case "tools/call":
			result, err := call(req.Params.Name, req.Params.Arguments)
			if err != nil {
				writeJSONRPCError(w, req.ID, -32602, "Front response refused")
				return
			}
			writeJSONRPCResult(w, req.ID, map[string]any{"content": []any{map[string]string{"type": "text", "text": string(result)}}})
		default:
			writeJSONRPCError(w, req.ID, -32601, "Method not found")
		}
	})
}
