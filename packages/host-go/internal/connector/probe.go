package connector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	testTimeout = 7 * time.Second
	maxTools    = 512
	maxPages    = 16
)

func (s *Service) CheckExternalHealth(ctx context.Context, id string) (ConnectorHealth, error) {
	res, err := s.probeExternal(ctx, id, false)
	return res.ConnectorHealth, err
}

func (s *Service) TestExternalConnector(ctx context.Context, id string) (ConnectorTestResult, error) {
	return s.probeExternal(ctx, id, true)
}

func (s *Service) probeExternal(ctx context.Context, id string, discover bool) (ConnectorTestResult, error) {
	start := time.Now()
	c, err := s.GetExternalConnector(ctx, id)
	if err != nil {
		return ConnectorTestResult{}, err
	}
	result := ConnectorTestResult{Tools: []ToolSummary{}}
	finish := func(status, detail string) (ConnectorTestResult, error) {
		result.ID, result.Status, result.Detail = id, status, detail
		result.CheckedAt = s.nowUTC().Format(time.RFC3339Nano)
		result.DurationMs = time.Since(start).Milliseconds()
		result.OK = status == "healthy"
		result.LatencyMs, result.Message = result.DurationMs, detail
		return result, nil
	}
	if !c.Enabled {
		result.Reason = "disabled"
		return finish("disabled", "Connector is disabled")
	}
	switch c.Transport {
	case "stdio":
		if validateExternalMetadata(c) != nil || validateStdio(&c, nil) != nil {
			result.Reason = "bad_config"
			return finish("misconfigured", "Invalid command or environment configuration")
		}
		result.Scope = "command"
		_, result.Env, result.EnvMissing, _ = launchEnv(c)
		path, err := exec.LookPath(c.Command)
		if err != nil {
			result.Reason = "not_found"
			return finish("unhealthy", "Executable not found or not executable")
		}
		result.Command = path
		if !discover {
			return finish("healthy", "Executable found; MCP not tested")
		}
	case "http", "streamable-http", "sse":
		u, err := url.Parse(c.URL)
		if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
			result.Reason = "bad_config"
			return finish("misconfigured", "Expected an HTTP or HTTPS endpoint without user information")
		}
	default:
		result.Reason = "bad_config"
		return finish("misconfigured", "Unsupported transport")
	}

	timeout := testTimeout
	if !discover {
		timeout = 2 * time.Second
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var tools []ToolSummary
	if c.Transport == "stdio" {
		select {
		case s.probeSlots <- struct{}{}:
			defer func() { <-s.probeSlots }()
		default:
			return ConnectorTestResult{}, ErrRateLimited
		}
		tools, err = s.probeStdio(probeCtx, c)
	} else {
		var raw string
		err = s.db.Reader().QueryRowContext(probeCtx, "SELECT stdio_json FROM mcp_servers WHERE id=?", id).Scan(&raw)
		if err == nil {
			var headers map[string]string
			headers, err = ResolveHTTPHeaders(probeCtx, raw, s.stdio.secrets)
			if err != nil {
				if errors.Is(err, errKeychain) {
					err = namedSecretUnavailableFailure(c)
				}
			} else if c.Transport == "sse" {
				tools, err = probeSSE(probeCtx, c.URL, discover, headers)
			} else {
				tools, err = probeHTTP(probeCtx, c.URL, discover, headers)
			}
		}
	}
	// Never surface transport errors, server messages, stderr or launch arguments.
	if probeCtx.Err() != nil {
		result.Reason = "timeout"
		return finish("unhealthy", "MCP probe timed out or canceled")
	}
	if err != nil {
		failure := probeFailure{reason: "not_mcp", text: "invalid MCP response"}
		errors.As(err, &failure)
		result.Reason, result.HTTPStatus = failure.reason, failure.status
		if failure.reason == "exited" {
			result.ExitCode = &failure.exit
		}
		return finish("unhealthy", "MCP probe failed: "+failure.text)
	}
	result.Scope = "mcp"
	if !discover {
		return finish("healthy", "MCP initialize verified")
	}
	result.Tools = tools
	return finish("healthy", "MCP tools/list verified")
}

type probeRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      string `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

type exchangeFunc func(req probeRequest, version string) (json.RawMessage, error)

var errInvalidReply = errors.New("invalid MCP response")

// probeFailure is a reason that is safe to show: our own words and a number,
// nothing the server or the transport said.
type probeFailure struct {
	reason, text string
	exit, status int
}

func (f probeFailure) Error() string { return f.text }

func namedSecretUnavailableFailure(c ExternalConnector) probeFailure {
	label := strings.TrimSpace(c.Name)
	if label == "" || label == c.ID {
		return probeFailure{
			reason: errKeychain.reason,
			text:   fmt.Sprintf("connector %q secret headers unavailable in Keychain", c.ID),
		}
	}
	return probeFailure{
		reason: errKeychain.reason,
		text:   fmt.Sprintf("connector %q (%s) secret headers unavailable in Keychain", label, c.ID),
	}
}

// orElse keeps a reason that is already known.
func orElse(err error, reason, text string) error {
	var known probeFailure
	if errors.As(err, &known) {
		return known
	}
	return probeFailure{reason: reason, text: text}
}

// clientReply answers a request of the server's own.
type clientReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *clientError    `json:"error,omitempty"`
}

type clientError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// incoming is one message of the server: the answer to our request (result or
// failed), a request of its own to be answered first, or neither, which is
// skipped: a notification, a line of a log, an answer to something else.
type incoming struct {
	result json.RawMessage
	failed bool
	reply  *clientReply
}

func readMessage(raw []byte, id string) incoming {
	var msg struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Error   json.RawMessage `json:"error"`
		Result  json.RawMessage `json:"result"`
	}
	if json.Unmarshal(raw, &msg) != nil || msg.JSONRPC != "2.0" {
		return incoming{}
	}
	hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
	switch {
	case msg.Method != "" && !hasID:
		return incoming{}
	case msg.Method == "ping":
		return incoming{reply: &clientReply{JSONRPC: "2.0", ID: msg.ID, Result: struct{}{}}}
	case msg.Method != "":
		// We offered no capabilities, so nothing else can be asked of us.
		return incoming{reply: &clientReply{JSONRPC: "2.0", ID: msg.ID, Error: &clientError{Code: -32601, Message: "Method not found"}}}
	}
	var gotID string
	if json.Unmarshal(msg.ID, &gotID) != nil || gotID != id {
		return incoming{}
	}
	return incoming{result: msg.Result, failed: len(msg.Error) != 0 || len(msg.Result) == 0}
}

func probeMCP(exchange exchangeFunc, discover bool) ([]ToolSummary, error) {
	tools, err := initializeMCP(exchange, discover)
	if err != nil || tools == nil {
		return nil, err
	}
	return toolSummaries(tools), nil
}

type mcpTool struct {
	ToolSummary
	InputSchema json.RawMessage `json:"inputSchema"`
}

func toolSummaries(tools []mcpTool) []ToolSummary {
	out := make([]ToolSummary, len(tools))
	for i, tool := range tools {
		out[i] = tool.ToolSummary
	}
	return out
}

func initializeMCP(exchange exchangeFunc, discover bool) ([]mcpTool, error) {
	raw, err := exchange(probeRequest{"2.0", "health-probe", "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "gian-host-probe", "version": "0.8.8"},
	}}, "")
	var init struct {
		Version      string                     `json:"protocolVersion"`
		Capabilities map[string]json.RawMessage `json:"capabilities"`
		ServerInfo   struct {
			Name string `json:"name"`
		} `json:"serverInfo"`
	}
	if err != nil || json.Unmarshal(raw, &init) != nil || len(init.Capabilities) == 0 || strings.TrimSpace(init.ServerInfo.Name) == "" {
		return nil, orElse(err, "not_mcp", "initialize failed")
	}
	switch init.Version {
	case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
	default:
		return nil, probeFailure{reason: "version", text: "unsupported protocol version"}
	}
	if !discover {
		return nil, nil
	}
	if _, err := exchange(probeRequest{"2.0", "", "notifications/initialized", struct{}{}}, init.Version); err != nil {
		return nil, orElse(err, "not_mcp", "initialized notification failed")
	}
	return listMCPTools(exchange, init.Version)
}

func listMCPTools(exchange exchangeFunc, version string) ([]mcpTool, error) {
	tools := []mcpTool{}
	params := map[string]string{}
	for page := 1; page <= maxPages; page++ {
		req := probeRequest{"2.0", fmt.Sprintf("tools-%d", page), "tools/list", params}
		raw, err := exchange(req, version)
		var list struct {
			Tools []mcpTool `json:"tools"`
			Next  string    `json:"nextCursor"`
		}
		if err != nil || json.Unmarshal(raw, &list) != nil || list.Tools == nil {
			return nil, orElse(err, "tools", "tools/list failed")
		}
		if len(tools)+len(list.Tools) > maxTools {
			return nil, probeFailure{reason: "tools", text: "tool limit exceeded"}
		}
		for _, tool := range list.Tools {
			if strings.TrimSpace(tool.Name) == "" || len(tool.Name) > 256 {
				return nil, probeFailure{reason: "tools", text: "invalid tool name"}
			}
			tools = append(tools, tool)
		}
		if list.Next == "" {
			return tools, nil
		}
		params["cursor"] = list.Next
	}
	return nil, probeFailure{reason: "tools", text: "page limit exceeded"}
}

// blanked stands in the page where a tool's name or description held a secret.
const blanked = "\u2022\u2022\u2022\u2022"

// canBeSecret keeps everyday values out of the search: a tool may say
// "production" or "8080" without giving anything away.
func canBeSecret(value string) bool {
	if len(value) < 8 {
		return false
	}
	if len(value) >= 16 {
		return true
	}
	letters, digits := true, true
	for _, r := range value {
		letters = letters && unicode.IsLetter(r)
		digits = digits && unicode.IsDigit(r)
	}
	return !letters && !digits
}

// publicTools blanks out secrets in the unabridged metadata first, so a value
// spanning the display limit cannot be partially exposed.
func publicTools(tools []ToolSummary, values ...string) []ToolSummary {
	secrets := slices.DeleteFunc(values, func(v string) bool { return !canBeSecret(v) })
	return redactTools(tools, secrets)
}

func redactTools(tools []ToolSummary, secrets []string) []ToolSummary {
	// The longest first: one secret can be a part of another.
	slices.SortFunc(secrets, func(a, b string) int { return len(b) - len(a) })
	var pairs []string
	for _, value := range secrets {
		if value != "" {
			pairs = append(pairs, value, blanked)
		}
	}
	redact := strings.NewReplacer(pairs...)
	for i := range tools {
		tools[i].Name = redact.Replace(tools[i].Name)
		tools[i].Description = redact.Replace(tools[i].Description)
		description := []rune(strings.TrimSpace(tools[i].Description))
		if len(description) > 256 {
			description = description[:256]
		}
		tools[i].Description = string(description)
	}
	return tools
}
