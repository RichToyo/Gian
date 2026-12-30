package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	BrowserBrokerPath            = "/v1/browser-use"
	browserBrokerMaxRequestBytes = 256 * 1024
	browserBrokerMaxRespBytes    = 6 * 1024 * 1024
	// Exact 35s timeout matching packages/host/src/tool/browser-broker.ts (P1-17).
	browserBrokerTimeout = 35 * time.Second
	browserActorMaxLen   = 512
)

var allowedBrowserMethods = map[string]bool{
	"browser.tabs":        true,
	"browser.open":        true,
	"browser.snapshot":    true,
	"browser.scroll":      true,
	"browser.batch":       true,
	"browser.diagnostics": true,
	"browser.click":       true,
	"browser.fill":        true,
	"browser.press":       true,
	"browser.wait":        true,
	"browser.evaluate":    true,
	"browser.screenshot":  true,
	"browser.go_back":     true,
	"browser.reload":      true,
	"browser.close":       true,
}

// BrowserActor carries the exact 2-key actor identity enforced by Desktop's BrowserUseBroker.
type BrowserActor struct {
	CallerID  string `json:"caller_id"`
	SessionID string `json:"session_id"`
}

// BrowserCallRequest carries the exact 3-key JSON payload accepted by POST /v1/browser-use.
type BrowserCallRequest struct {
	Method string       `json:"method"`
	Params any          `json:"params"`
	Actor  BrowserActor `json:"actor"`
}

// BrowserBrokerClient calls Electron's Browser Use UDS broker
// (GIAN_DESKTOP_BROWSER_BROKER_SOCKET -> POST /v1/browser-use).
type BrowserBrokerClient struct {
	socketPath string
	client     *http.Client
}

// NewBrowserBrokerClient creates a client for the Browser Use Broker.
// When socketPath is empty, all calls fail cleanly with ErrBrokerUnavailable.
func NewBrowserBrokerClient(socketPath string) *BrowserBrokerClient {
	trimmed := strings.TrimSpace(socketPath)
	var client *http.Client
	if trimmed != "" {
		client = newUnixHTTPClient(trimmed, browserBrokerTimeout)
	}
	return &BrowserBrokerClient{
		socketPath: trimmed,
		client:     client,
	}
}

// Available reports whether the broker socket path is configured.
func (c *BrowserBrokerClient) Available() bool {
	return c != nil && c.socketPath != ""
}

// ValidateBrowserActor enforces the strict actor invariant before dispatch:
// caller_id and session_id must be non-empty <= 512 chars and
// caller_id MUST strictly equal "internal-session:" + session_id.
func ValidateBrowserActor(actor BrowserActor) error {
	if strings.TrimSpace(actor.SessionID) == "" || len(actor.SessionID) > browserActorMaxLen {
		return fmt.Errorf("%w: actor.session_id must be non-empty and <= %d chars", errInvalidArgument, browserActorMaxLen)
	}
	if strings.TrimSpace(actor.CallerID) == "" || len(actor.CallerID) > browserActorMaxLen {
		return fmt.Errorf("%w: actor.caller_id must be non-empty and <= %d chars", errInvalidArgument, browserActorMaxLen)
	}
	expected := "internal-session:" + actor.SessionID
	if actor.CallerID != expected {
		return fmt.Errorf("%w: actor.caller_id must equal %q", errInvalidArgument, expected)
	}
	return nil
}

// EndSession clears transient Browser activity without closing user tabs.
// This private notification is best effort. Desktop also expires activity locally.
func (c *BrowserBrokerClient) EndSession(ctx context.Context, sessionID string) {
	actor := BrowserActor{CallerID: "internal-session:" + sessionID, SessionID: sessionID}
	if !c.Available() || ValidateBrowserActor(actor) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	_, _ = postUnixJSON(ctx, c.client, "browser", BrowserBrokerPath+"/session-ended", actor, browserBrokerMaxRequestBytes, browserBrokerMaxRespBytes)
}

// Call validates method and strict actor invariants before dispatching over UDS,
// and strictly validates the response envelope ({ok:true, data:{...}} — rejecting data:null).
func (c *BrowserBrokerClient) Call(ctx context.Context, method string, params any, actor BrowserActor) (json.RawMessage, error) {
	if c == nil {
		return nil, ErrBrokerUnavailable
	}
	if err := validateNonEmptySocket(c.socketPath); err != nil {
		return nil, err
	}
	if !allowedBrowserMethods[method] {
		return nil, fmt.Errorf("%w: unsupported browser method %q", errInvalidArgument, method)
	}
	if err := ValidateBrowserActor(actor); err != nil {
		return nil, err
	}
	if params == nil {
		params = map[string]any{}
	}

	req := BrowserCallRequest{
		Method: method,
		Params: params,
		Actor:  actor,
	}
	res, err := postUnixJSON(ctx, c.client, "browser", BrowserBrokerPath, req, browserBrokerMaxRequestBytes, browserBrokerMaxRespBytes)
	if err != nil {
		return nil, err
	}

	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(res.Body, &rawFields); err != nil || rawFields == nil {
		return nil, fmt.Errorf("desktop browser broker: decode response (status=%d): invalid JSON", res.StatusCode)
	}
	okRaw, hasOK := rawFields["ok"]
	if !hasOK {
		return nil, fmt.Errorf("desktop browser broker: response missing ok boolean")
	}
	var okVal bool
	if err := json.Unmarshal(okRaw, &okVal); err != nil {
		return nil, fmt.Errorf("desktop browser broker: response ok is not boolean")
	}

	if res.StatusCode != http.StatusOK || !okVal {
		bErr := &BrokerError{
			Broker:     "browser",
			StatusCode: res.StatusCode,
			Code:       "INTERNAL_ERROR",
		}
		if errRaw, hasErr := rawFields["error"]; hasErr {
			var parsedErr struct {
				Code      string         `json:"code"`
				Message   string         `json:"message"`
				Retryable bool           `json:"retryable"`
				Details   map[string]any `json:"details"`
			}
			if err := json.Unmarshal(errRaw, &parsedErr); err == nil && parsedErr.Code != "" {
				bErr.Code = parsedErr.Code
				bErr.Message = parsedErr.Message
				bErr.Retryable = parsedErr.Retryable
				bErr.Details = parsedErr.Details
			}
		}
		return nil, bErr
	}

	dataRaw, hasData := rawFields["data"]
	trimmedData := bytes.TrimSpace(dataRaw)
	if !hasData || len(trimmedData) == 0 || bytes.Equal(trimmedData, []byte("null")) {
		return nil, fmt.Errorf("desktop browser broker: success response missing or null data field")
	}
	var dataObj map[string]json.RawMessage
	if err := json.Unmarshal(trimmedData, &dataObj); err != nil || dataObj == nil {
		return nil, fmt.Errorf("desktop browser broker: success response data must be a JSON object")
	}
	return dataRaw, nil
}
