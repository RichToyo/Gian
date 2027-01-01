package mcp

import (
	"context"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func (d *Dispatcher) createLifecycleConnector(ctx context.Context, reqID, botID string, params map[string]any) ToolResult {
	if d.conn == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "connector service unavailable")
	}
	var wake *bool
	if value, ok := params["wake"].(bool); ok {
		wake = &value
	}
	var ttl *int64
	if _, ok := params["ttl_seconds"]; ok {
		value := int64(intParam(params, "ttl_seconds", 0))
		ttl = &value
	}
	var limit *int
	if _, ok := params["max_events"]; ok {
		value := intParam(params, "max_events", 0)
		limit = &value
	}
	result, err := d.conn.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: strParam(params, "name"), Description: strParam(params, "description"), Wake: wake, TTLSeconds: ttl, ExpiresAt: strParam(params, "expires_at"), MaxEvents: limit})
	if err != nil {
		return mapConnectorError(reqID, err)
	}
	return okResult(reqID, map[string]any{"binding": result.Binding, "send_command": result.SendCommand, "example": result.Example})
}
func (d *Dispatcher) createLifecycleDeadline(ctx context.Context, reqID, botID string, params map[string]any, origin pa.TurnOrigin) ToolResult {
	result, err := d.pa.ScheduleDeadline(ctx, botID, pa.DeadlineRequest{DueAt: strParam(params, "due_at"), Note: strParam(params, "note"), AssignmentID: strParam(params, "assignment_id"), JobID: strParam(params, "job_id"), CallerOrigin: &origin, CancelOnConnectorBindingID: strParam(params, "cancel_on_connector_binding_id"), CancelOnEventKind: strParam(params, "cancel_on_event_kind")})
	if err != nil {
		return mapPAError(reqID, err)
	}
	return okResult(reqID, result)
}
