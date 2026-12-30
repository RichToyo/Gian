package mcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// The wire request owns one sample, including envelope errors, ledger
// replays, and calls which never reach the canonical executor.
type paInvocation struct {
	sample  sqlite.PAToolCall
	callKey string
}
type paInvocationKey struct{}

func (p *paInvocation) workProgress() bool {
	return p != nil && p.sample.Tool == "work_manage"
}

func tupleHash(parts ...string) string {
	// JSON array framing distinguishes empty fields and embedded delimiters.
	raw, _ := json.Marshal(parts)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func autoPAKey(sessionID, turnID, callID string) string {
	return "pa-" + tupleHash(sessionID, turnID, callID)
}

func (d *Dispatcher) beginPAInvocation(ctx context.Context, a Actor, name, callID string) *paInvocation {
	started := d.nowUTC()
	session, turn, _ := d.resolveTraceIDs(ctx, a)
	var group string
	if session != "" && turn != "" {
		group = tupleHash(session, turn)
	}
	// Never persist a caller-supplied name, method, action or request ID.
	tool := "unknown"
	if t, ok := lookupPATool(name); ok {
		tool = t.name
	} else if def, ok := LookupTool(name); ok {
		tool = def.Name
	} else if name == botCall || name == "gian_call" {
		tool = name
	} else if strings.HasPrefix(name, "cua_") {
		tool = "cua"
	} else if strings.HasPrefix(name, "stdio_") {
		tool = "stdio"
	}
	return &paInvocation{sample: sqlite.PAToolCall{Tool: tool, StartedAt: started, TurnKey: group}, callKey: autoPAKey(session, turn, callID)}
}

func (p *paInvocation) finish(ctx context.Context, d *Dispatcher, method string, res ToolResult) {
	if def, ok := LookupTool(method); ok {
		p.sample.Method = def.Name
	}
	p.sample.Outcome = sqlite.PAExecutionError
	if res.OK {
		p.sample.Outcome = sqlite.PASuccess
	} else if res.Error != nil {
		switch res.Error.Code {
		case ErrCodeInvalidArgument, ErrCodeInvalidInteractionResponse:
			p.sample.Outcome = sqlite.PASchemaFailure
		case ErrCodePermissionDenied:
			p.sample.Outcome = sqlite.PAPermissionDenied
		}
	}
	p.sample.LatencyMS = max(0, d.nowUTC().Sub(p.sample.StartedAt).Milliseconds())
	traceCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if err := d.db.RecordPAToolCall(traceCtx, p.sample); err != nil {
		d.logTelemetryDebug("mcp: failed to record PA tool call", "error", err)
	}
}

func nativeToolResult(raw json.RawMessage, err error) ToolResult {
	if errors.Is(err, errCUADenied) || errors.Is(err, errCUAProvis) {
		return errResult("", ErrCodePermissionDenied, "access denied")
	}
	if errors.Is(err, errCUABadArgs) {
		return errResult("", ErrCodeInvalidArgument, "invalid arguments")
	}
	var result struct {
		IsError bool `json:"isError"`
	}
	if err != nil || json.Unmarshal(raw, &result) != nil || result.IsError {
		return errResult("", ErrCodeInternalError, "native tool failed")
	}
	return okResult("", nil)
}
