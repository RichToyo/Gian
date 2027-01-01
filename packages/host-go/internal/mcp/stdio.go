package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const stdioGrant = "stdio_*"

// Check the authenticated grant and channel scope before resolving any
// registered command. Never launch a disabled connector to discover its tools.
func (s *Server) stdioIDs(ctx context.Context, a Actor) []string {
	if s.conn == nil || !a.HasGrant(stdioGrant) {
		return nil
	}
	excluded, reason := s.dispatcher.agentOptOuts(ctx, a)
	if reason != "" {
		return nil
	}
	entries, err := s.conn.ListExternalConnectors(ctx)
	if err != nil {
		return nil
	}
	var ids []string
	counts := make(map[string]int)
	for _, c := range entries {
		if !c.Enabled || c.Transport != "stdio" || c.ID == "gian" || c.ID == "gian-builtin" || c.ID == sqlite.MCPBrowser || c.ID == sqlite.MCPComputer {
			continue
		}
		counts[connector.StdioPrefix(c.ID)]++
		if !excluded[c.ID] {
			ids = append(ids, c.ID)
		}
	}
	return slices.DeleteFunc(ids, func(id string) bool { return counts[connector.StdioPrefix(id)] != 1 })
}

// Return the same structured denial for stale direct names and dispatcher
// attempts. Only direct calls can execute, and callStdio rechecks the registry
// and permissions independently before forwarding the original JSON.
func (s *Server) deniedStdioCall(ctx context.Context, a Actor, reqID, name string, args map[string]any) *ToolResult {
	if name == "gian_call" || (a.Role == RolePABot && name == botCall) {
		name, _ = args["method"].(string)
	}
	if !strings.HasPrefix(name, "stdio_") || !a.HasGrant(stdioGrant) {
		return nil
	}
	excluded, reason := s.dispatcher.agentOptOuts(ctx, a)
	if a.Provisional {
		reason = "provisional_credential"
	}
	for id := range excluded {
		if id != sqlite.MCPBrowser && id != sqlite.MCPComputer && strings.HasPrefix(name, connector.StdioPrefix(id)) {
			reason = "agent_stdio_opt_out"
			break
		}
	}
	if reason == "" {
		return nil
	}
	s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "denied", reason)
	denied := errResult(reqID, ErrCodePermissionDenied, "Stdio connector denied: "+reason)
	return &denied
}

// Discovery is best-effort. A broken external command cannot suppress
// built-in tools, block every other child, or multiply the time budget.
func (s *Server) stdioTools(ctx context.Context, a Actor) []connector.StdioTool {
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	ids := s.stdioIDs(ctx, a)
	results := make([][]connector.StdioTool, len(ids))
	var wg sync.WaitGroup
	jobs := make(chan int)
	for range min(4, len(ids)) {
		wg.Go(func() {
			for i := range jobs {
				start := time.Now()
				err := ctx.Err()
				if err == nil {
					results[i], err = s.conn.StdioTools(ctx, a.SessionID, ids[i])
				}
				if err != nil {
					category := "connector_failed"
					switch {
					case errors.Is(err, context.DeadlineExceeded), errors.Is(ctx.Err(), context.DeadlineExceeded):
						category = "timeout"
					case errors.Is(err, context.Canceled), errors.Is(ctx.Err(), context.Canceled):
						category = "canceled"
					}
					logger := s.dispatcher.logger
					if logger == nil {
						logger = slog.Default()
					}
					logger.Warn("stdio discovery failed", "connector_id", ids[i], "category", category, "elapsed_ms", time.Since(start).Milliseconds())
				}
			}
		})
	}
	for i := range ids {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return slices.Concat(results...)
}

func (s *Server) callStdio(w http.ResponseWriter, r *http.Request, a Actor, rpcID json.RawMessage, name string, params json.RawMessage) ToolResult {
	ctx := r.Context()
	for _, id := range s.stdioIDs(ctx, a) {
		if !strings.HasPrefix(name, connector.StdioPrefix(id)) {
			continue
		}
		// The HTTP envelope was validated above. Preserve numeric arguments
		// without an intermediate float64 conversion on the forwarded wire.
		var call struct {
			Arguments json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(params, &call) != nil {
			break
		}
		raw, err := s.conn.CallStdio(ctx, a.SessionID, id, name, call.Arguments)
		if err != nil {
			s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "error", "connector_failed")
			writeJSONRPCError(w, rpcID, -32603, "stdio connector unavailable or call failed")
			return errResult("", ErrCodeInternalError, "stdio connector unavailable")
		}
		s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "allowed", "")
		writeJSONRPCResult(w, rpcID, raw)
		return nativeToolResult(raw, nil)
	}
	s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "denied", "connector_not_allowed")
	writeJSONRPCError(w, rpcID, -32602, "unknown or unauthorized stdio tool")
	return errResult("", ErrCodePermissionDenied, "unauthorized stdio tool")
}
