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
	ComputerBrokerPath            = "/v1/computer-use"
	computerBrokerMaxRequestBytes = 256 * 1024
	computerBrokerMaxRespBytes    = 1024 * 1024
	computerBrokerTimeout         = 20 * time.Second
	computerActorMaxLen           = 512
)

var allowedComputerMethods = map[string]bool{
	"computer.status": true, "computer.lease": true, "computer.watch": true,
	"computer.configure":      true,
	"computer.install":        true,
	"computer.install.status": true,
	"computer.uninstall":      true,
}

type ComputerActor struct {
	CallerID  string `json:"caller_id"`
	SessionID string `json:"session_id"`
}

type ComputerCallRequest struct {
	Method string        `json:"method"`
	Params any           `json:"params"`
	Actor  ComputerActor `json:"actor"`
}

type ComputerBrokerClient struct {
	socketPath string
	client     *http.Client
}

func NewComputerBrokerClient(socketPath string) *ComputerBrokerClient {
	trimmed := strings.TrimSpace(socketPath)
	var client *http.Client
	if trimmed != "" {
		client = newUnixHTTPClient(trimmed, computerBrokerTimeout)
	}
	return &ComputerBrokerClient{socketPath: trimmed, client: client}
}

func (c *ComputerBrokerClient) Available() bool { return c != nil && c.socketPath != "" }

func ValidateComputerActor(actor ComputerActor) error {
	if strings.TrimSpace(actor.SessionID) == "" || len(actor.SessionID) > computerActorMaxLen {
		return fmt.Errorf("%w: actor.session_id must be non-empty and <= %d chars", errInvalidArgument, computerActorMaxLen)
	}
	if strings.TrimSpace(actor.CallerID) == "" || len(actor.CallerID) > computerActorMaxLen {
		return fmt.Errorf("%w: actor.caller_id must be non-empty and <= %d chars", errInvalidArgument, computerActorMaxLen)
	}
	expected := "internal-session:" + actor.SessionID
	if actor.CallerID != expected {
		return fmt.Errorf("%w: actor.caller_id must equal %q", errInvalidArgument, expected)
	}
	return nil
}

func (c *ComputerBrokerClient) Call(ctx context.Context, method string, params any, actor ComputerActor) (json.RawMessage, error) {
	if c == nil {
		return nil, ErrBrokerUnavailable
	}
	if err := validateNonEmptySocket(c.socketPath); err != nil {
		return nil, err
	}
	if !allowedComputerMethods[method] {
		return nil, fmt.Errorf("%w: unsupported computer method %q", errInvalidArgument, method)
	}
	if err := ValidateComputerActor(actor); err != nil {
		return nil, err
	}
	switch method {
	case "computer.install", "computer.install.status", "computer.uninstall":
		if actor.SessionID != "settings-computer-use" {
			return nil, fmt.Errorf("%w: installer requires the settings actor", errInvalidArgument)
		}
	}
	if params == nil {
		params = map[string]any{}
	}
	res, err := postUnixJSON(ctx, c.client, "computer", ComputerBrokerPath, ComputerCallRequest{Method: method, Params: params, Actor: actor}, computerBrokerMaxRequestBytes, computerBrokerMaxRespBytes)
	if err != nil {
		return nil, err
	}
	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(res.Body, &rawFields); err != nil || rawFields == nil {
		return nil, fmt.Errorf("desktop computer broker: decode response (status=%d): invalid JSON", res.StatusCode)
	}
	okRaw, hasOK := rawFields["ok"]
	if !hasOK {
		return nil, fmt.Errorf("desktop computer broker: response missing ok boolean")
	}
	var okVal bool
	if err := json.Unmarshal(okRaw, &okVal); err != nil {
		return nil, fmt.Errorf("desktop computer broker: response ok is not boolean")
	}
	if res.StatusCode != http.StatusOK || !okVal {
		bErr := &BrokerError{Broker: "computer", StatusCode: res.StatusCode, Code: "INTERNAL_ERROR"}
		if errRaw, hasErr := rawFields["error"]; hasErr {
			var parsedErr struct {
				Code      string         `json:"code"`
				Message   string         `json:"message"`
				Retryable bool           `json:"retryable"`
				Details   map[string]any `json:"details"`
			}
			if err := json.Unmarshal(errRaw, &parsedErr); err == nil && parsedErr.Code != "" {
				bErr.Code, bErr.Message, bErr.Retryable, bErr.Details = parsedErr.Code, parsedErr.Message, parsedErr.Retryable, parsedErr.Details
			}
		}
		return nil, bErr
	}
	dataRaw, hasData := rawFields["data"]
	trimmedData := bytes.TrimSpace(dataRaw)
	if !hasData || len(trimmedData) == 0 || bytes.Equal(trimmedData, []byte("null")) {
		return nil, fmt.Errorf("desktop computer broker: success response missing or null data field")
	}
	var dataObj map[string]json.RawMessage
	if err := json.Unmarshal(trimmedData, &dataObj); err != nil || dataObj == nil {
		return nil, fmt.Errorf("desktop computer broker: success response data must be a JSON object")
	}
	return dataRaw, nil
}
