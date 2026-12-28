package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const stdioGrant = "stdio_*"

// Use the registered external-service policy, not the tool name or a
// caller-supplied bot ID. An explicitly narrowed credential, external
// controller or supervised worker must not gain a new execution path.
func (s *Server) stdioIDs(ctx context.Context, a Actor) []string {
	if s.conn == nil || a.Kind != ActorInternalSession || a.SessionID == "" || !a.HasGrant(stdioGrant) || a.Role == RolePAWorker {
		return nil
	}
	var excluded []string
	if a.Role == RolePABot {
		if a.SearchScope != pa.SearchScopeDM && a.SearchScope != pa.SearchScopeChannel {
			return nil
		}
		var raw string
		err := s.dispatcher.db.Reader().QueryRowContext(ctx, `
			SELECT mcp_opt_outs_json FROM pa_bots
			WHERE id=? AND session_id=? AND deleted_at IS NULL`, a.BotID, a.SessionID).Scan(&raw)
		if err != nil || json.Unmarshal([]byte(raw), &excluded) != nil || excluded == nil {
			return nil
		}
	}
	entries, err := s.conn.ListExternalConnectors(ctx)
	if err != nil {
		return nil
	}
	var ids []string
	counts := make(map[string]int)
	for _, c := range entries {
		if !c.Enabled || c.Transport != "stdio" || c.ID == "gian" || c.ID == "gian-builtin" || slices.Contains(excluded, c.ID) {
			continue
		}
		ids = append(ids, c.ID)
		counts[connector.StdioPrefix(c.ID)]++
	}
	return slices.DeleteFunc(ids, func(id string) bool { return counts[connector.StdioPrefix(id)] != 1 })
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
				if ctx.Err() == nil {
					results[i], _ = s.conn.StdioTools(ctx, a.SessionID, ids[i])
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

func (s *Server) callStdio(w http.ResponseWriter, r *http.Request, a Actor, rpcID json.RawMessage, name string, params json.RawMessage) {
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
			return
		}
		s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "allowed", "")
		writeJSONRPCResult(w, rpcID, raw)
		return
	}
	s.dispatcher.logToolAccessAudit(ctx, a, "stdio", "denied", "connector_not_allowed")
	writeJSONRPCError(w, rpcID, -32602, "unknown or unauthorized stdio tool")
}
