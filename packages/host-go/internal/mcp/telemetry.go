package mcp

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func (d *Dispatcher) nowUTC() time.Time {
	if d != nil && d.clock != nil {
		return d.clock().UTC()
	}
	return time.Now().UTC()
}

// sortedParamKeys extracts ONLY sorted top-level JSON key names from params.
// Parameter values are never read, formatted, logged, or stored.
func sortedParamKeys(params map[string]any) []string {
	if len(params) == 0 {
		return []string{}
	}
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (d *Dispatcher) resolveTraceIDs(ctx context.Context, actor Actor) (sessionID, turnID, botID string) {
	sessionID = strings.TrimSpace(actor.SessionID)
	botID = strings.TrimSpace(actor.BotID)
	if d == nil || d.db == nil {
		return sessionID, "", botID
	}
	if botID == "" && sessionID != "" {
		botID = d.db.LookupBotIDBySession(ctx, sessionID)
	}
	if sessionID != "" {
		turnID = d.db.LookupActiveTurnID(ctx, sessionID)
	}
	if turnID == "" && botID != "" && d.pa != nil {
		if orig, running, err := d.pa.ActiveRunningTurnOrigin(ctx, botID); err == nil && running && strings.TrimSpace(orig.TurnID) != "" {
			turnID = strings.TrimSpace(orig.TurnID)
		}
	}
	return sessionID, turnID, botID
}

// recordMCPTrace writes a lightweight, secret-free MCP call record to trace_events.
// It is strictly fail-open: database errors are logged and never affect the MCP call.
func (d *Dispatcher) recordMCPTrace(ctx context.Context, actor Actor, method string, rawParams map[string]any, res ToolResult, startedAt time.Time, preTurnID, preBotID string) {
	if d == nil || d.db == nil {
		return
	}
	traceCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()

	sessionID := strings.TrimSpace(actor.SessionID)
	turnID := strings.TrimSpace(preTurnID)
	botID := strings.TrimSpace(preBotID)
	if botID == "" || (turnID == "" && sessionID != "") {
		_, resolvedTurn, resolvedBot := d.resolveTraceIDs(traceCtx, actor)
		if botID == "" {
			botID = resolvedBot
		}
		if turnID == "" {
			turnID = resolvedTurn
		}
	}

	errCode := ""
	if !res.OK {
		if res.Error != nil && strings.TrimSpace(res.Error.Code) != "" {
			errCode = strings.TrimSpace(res.Error.Code)
		} else {
			errCode = ErrCodeInternalError
		}
	}

	finishedAt := d.nowUTC()
	latencyMS := finishedAt.Sub(startedAt).Milliseconds()
	if latencyMS < 0 {
		latencyMS = 0
	}

	keys := sortedParamKeys(rawParams)
	if _, ok := ctx.Value(paInvocationKey{}).(*paInvocation); ok {
		// A malformed PA request can put arbitrary text in a method or even a
		// field name. Only known metadata belongs in the legacy trace as well.
		if def, known := LookupTool(method); known {
			props, _ := def.InputSchema["properties"].(map[string]any)
			keys = slices.DeleteFunc(keys, func(k string) bool { _, valid := props[k]; return !valid })
		} else {
			keys = nil
			if method != "gian_call" && !slices.Contains(cuaAllowed, strings.TrimPrefix(method, "cua_")) {
				method = "unknown"
			}
		}
	}
	err := d.db.RecordMCPTrace(traceCtx, sqlite.MCPTraceEvent{
		SessionID: sessionID,
		TurnID:    turnID,
		BotID:     botID,
		Method:    method,
		ParamKeys: keys,
		OK:        res.OK,
		ErrorCode: errCode,
		LatencyMS: latencyMS,
		CreatedAt: finishedAt,
	})
	if err != nil {
		logger := d.logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.Debug("mcp: failed to record trace_events telemetry", "method", method, "error", err)
	}
}

func (d *Dispatcher) recordTurnMemoryRead(ctx context.Context, actor Actor, origin pa.TurnOrigin) {
	if d == nil || d.db == nil {
		return
	}
	turnID := strings.TrimSpace(origin.TurnID)
	if turnID == "" && strings.TrimSpace(actor.SessionID) != "" {
		turnID = d.db.LookupActiveTurnID(ctx, actor.SessionID)
	}
	if turnID == "" {
		return
	}
	if err := d.db.IncrementTurnMemoryReads(context.WithoutCancel(ctx), turnID, 1); err != nil {
		d.logTelemetryDebug("mcp: failed to increment turn memory_reads", "turn_id", turnID, "error", err)
	}
}

func (d *Dispatcher) recordTurnMemorySearchHits(ctx context.Context, actor Actor, origin pa.TurnOrigin, res pa.SearchResult) {
	if d == nil || d.db == nil {
		return
	}
	memHits := 0
	for _, h := range res.Results {
		if strings.EqualFold(strings.TrimSpace(h.Source), "memory") {
			memHits++
		}
	}
	if memHits == 0 {
		return
	}
	turnID := strings.TrimSpace(origin.TurnID)
	if turnID == "" && strings.TrimSpace(actor.SessionID) != "" {
		turnID = d.db.LookupActiveTurnID(ctx, actor.SessionID)
	}
	if turnID == "" {
		return
	}
	if err := d.db.IncrementTurnMemorySearchHits(context.WithoutCancel(ctx), turnID, memHits); err != nil {
		d.logTelemetryDebug("mcp: failed to increment turn memory_search_hits", "turn_id", turnID, "error", err)
	}
}

// recordOutboundIMReply updates turns.first_reply_at and links the outbound bot
// message_id to its originating turn_id for reaction feedback attribution.
func (d *Dispatcher) recordOutboundIMReply(ctx context.Context, turnID, sessionID, botID string, out any) {
	if d == nil || d.db == nil {
		return
	}
	tid := strings.TrimSpace(turnID)
	if tid == "" && strings.TrimSpace(sessionID) != "" {
		tid = d.db.LookupActiveTurnID(ctx, sessionID)
	}
	if tid == "" {
		return
	}
	tCtx := context.WithoutCancel(ctx)
	if err := d.db.RecordTurnFirstReply(tCtx, tid, d.nowUTC()); err != nil {
		d.logTelemetryDebug("mcp: failed to record turn first_reply_at", "turn_id", tid, "error", err)
	}
	msgID, convID := extractSentIMMessageMeta(out)
	if msgID != "" {
		if err := d.db.LinkMessageToTurn(tCtx, msgID, convID, tid, sessionID, botID); err != nil {
			d.logTelemetryDebug("mcp: failed to link message to turn", "turn_id", tid, "message_id", msgID, "error", err)
		}
	}
}

func (d *Dispatcher) logTelemetryDebug(msg string, args ...any) {
	logger := d.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Debug(msg, args...)
}

func extractSentIMMessageMeta(out any) (messageID, conversationID string) {
	if out == nil {
		return "", ""
	}
	extractFromMap := func(m map[string]any) (string, string) {
		if m == nil {
			return "", ""
		}
		if rawMsg, ok := m["message"]; ok && rawMsg != nil {
			if mm, ok := rawMsg.(map[string]any); ok {
				mid, _ := mm["id"].(string)
				cid, _ := mm["conversation_id"].(string)
				if cid == "" {
					cid, _ = mm["conversationId"].(string)
				}
				return strings.TrimSpace(mid), strings.TrimSpace(cid)
			}
		}
		mid, _ := m["id"].(string)
		if mid == "" {
			mid, _ = m["message_id"].(string)
		}
		cid, _ := m["conversation_id"].(string)
		if cid == "" {
			cid, _ = m["conversationId"].(string)
		}
		return strings.TrimSpace(mid), strings.TrimSpace(cid)
	}

	if m, ok := out.(map[string]any); ok {
		if mid, cid := extractFromMap(m); mid != "" {
			return mid, cid
		}
	}
	raw, err := json.Marshal(out)
	if err != nil {
		return "", ""
	}
	var generic map[string]any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return "", ""
	}
	return extractFromMap(generic)
}
