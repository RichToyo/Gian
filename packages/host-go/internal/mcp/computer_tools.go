package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const ComputerUseEnabledConfigKey = "computer_use_enabled"

func ComputerUseEnabled(ctx context.Context, d *Dispatcher) (bool, error) {
	value, ok, err := d.db.Settings().GetRaw(ctx, ComputerUseEnabledConfigKey)
	if err != nil || !ok {
		return false, err
	}
	return value == "true", nil
}

func SetComputerUseEnabled(ctx context.Context, d *Dispatcher, enabled bool) error {
	value := "false"
	if enabled {
		value = "true"
	}
	return d.db.Settings().SetRaw(ctx, ComputerUseEnabledConfigKey, value)
}

func (d *Dispatcher) execComputer(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if actor.Kind != ActorInternalSession || actor.SessionID == "" {
		return errResult(reqID, ErrCodePermissionDenied, "computer.* tools require an internal session caller")
	}
	if (method != "computer.status" && method != "computer.wait") && actor.SearchScope != pa.SearchScopeDM {
		return errResult(reqID, ErrCodePermissionDenied, "computer screenshots and desktop actions are allowed only in private DM sessions")
	}
	enabled, err := ComputerUseEnabled(ctx, d)
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, "failed to read Computer Use setting")
	}
	if !enabled {
		return errResult(reqID, ErrCodePermissionDenied, "Computer Use is disabled. Enable it in Settings before using computer tools.")
	}
	if d.computer == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "desktop computer broker is not available")
	}
	raw, err := d.computer.CallComputer(ctx, method, params, "internal-session:"+actor.SessionID, actor.SessionID)
	if err != nil {
		if errors.Is(err, desktop.ErrBrokerUnavailable) {
			return errResult(reqID, ErrCodeExecutorNotReady, "desktop computer broker is not available")
		}
		var brokerErr *desktop.BrokerError
		if errors.As(err, &brokerErr) {
			return ToolResult{OK: false, RequestID: reqID, Error: &ToolError{Code: brokerErr.Code, Message: brokerErr.Message, Retryable: brokerErr.Retryable, Details: brokerErr.Details}}
		}
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return errResult(reqID, ErrCodeInternalError, "invalid computer broker JSON response")
	}
	return okResult(reqID, parsed)
}

func (d *Dispatcher) SetComputerClient(client *desktop.ComputerBrokerClient) {
	d.computer = desktopComputerAdapter{client: client}
}

func IsComputerUseMethod(method string) bool { return strings.HasPrefix(method, "computer.") }
