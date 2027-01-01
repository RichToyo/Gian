package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	MCPBrowser    = "browser"
	MCPComputer   = "computer-use"
	mcpOptOutsKey = "mcp.agent_opt_outs"
)

// MCPOptOuts is the sparse source ID -> agent IDs map in the settings KV.
type MCPOptOuts map[string][]string

func decodeMCPOptOuts(raw string) (MCPOptOuts, error) {
	var excluded MCPOptOuts
	if json.Unmarshal([]byte(raw), &excluded) != nil || excluded == nil {
		return nil, errors.New("invalid MCP agent permissions")
	}
	for source, ids := range excluded {
		if source == "" || ids == nil || slices.Contains(ids, "") {
			return nil, errors.New("invalid MCP agent permission entry")
		}
	}
	return excluded, nil
}

func readMCPOptOuts(ctx context.Context, q queryRowContext) (MCPOptOuts, error) {
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM config WHERE key=?", mcpOptOutsKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return MCPOptOuts{}, nil
	}
	if err != nil {
		return nil, err
	}
	return decodeMCPOptOuts(raw)
}

// SessionMCPOptOuts reads the running agent and its current permissions in
// one snapshot. A legacy session with NULL agent_id has no explicit opt-outs.
func (db *DB) SessionMCPOptOuts(ctx context.Context, sessionID string) (map[string]bool, error) {
	var agent, raw string
	err := db.reader.QueryRowContext(ctx, `SELECT coalesce(s.agent_id,''), coalesce(c.value,'{}')
        FROM sessions s LEFT JOIN config c ON c.key=? WHERE s.id=?`, mcpOptOutsKey, sessionID).Scan(&agent, &raw)
	if err != nil {
		return nil, err
	}
	excluded, err := decodeMCPOptOuts(raw)
	if err != nil {
		return nil, err
	}
	disabled := make(map[string]bool)
	for source, ids := range excluded {
		if slices.Contains(ids, agent) {
			disabled[source] = true
		}
	}
	return disabled, nil
}

// MCPSource includes globally disabled connectors so a preference can be
// configured independently of registry availability.
type MCPSource struct {
	ID   string
	Name string
}

func mcpSources(ctx context.Context, q connQuerier) ([]MCPSource, error) {
	sources := []MCPSource{{MCPBrowser, "Browser Use"}, {MCPComputer, "Computer Use"}}
	rows, err := q.QueryContext(ctx, `SELECT id, name FROM mcp_servers
        WHERE transport IN ('stdio','http','streamable-http','sse') AND id NOT IN ('gian','gian-builtin',?,?) ORDER BY id`, MCPBrowser, MCPComputer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var s MCPSource
		if err := rows.Scan(&s.ID, &s.Name); err != nil {
			return nil, err
		}
		sources = append(sources, s)
	}
	return sources, rows.Err()
}

func (db *DB) MCPPermissions(ctx context.Context) ([]MCPSource, MCPOptOuts, error) {
	sources, err := mcpSources(ctx, db.reader)
	if err != nil {
		return nil, nil, err
	}
	excluded, err := readMCPOptOuts(ctx, db.reader)
	return sources, excluded, err
}

// SetMCPAgentEnabled validates both IDs and modifies one cell in the same
// immediate transaction, including when different callers toggle in parallel.
func (db *DB) SetMCPAgentEnabled(ctx context.Context, source, agent string, enabled bool) error {
	if strings.TrimSpace(source) == "" || strings.TrimSpace(agent) == "" {
		return storage.ErrInvalid
	}
	return db.withWriteTx(ctx, func(tx *sql.Tx) error {
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)", agent).Scan(&exists); err != nil {
			return err
		}
		sources, err := mcpSources(ctx, tx)
		if err != nil {
			return err
		}
		if !exists || !slices.ContainsFunc(sources, func(s MCPSource) bool { return s.ID == source }) {
			return storage.ErrInvalid
		}
		excluded, err := readMCPOptOuts(ctx, tx)
		if err != nil {
			return err
		}
		ids := slices.DeleteFunc(excluded[source], func(id string) bool { return id == agent })
		if !enabled {
			ids = append(ids, agent)
			slices.Sort(ids)
		}
		if len(ids) == 0 {
			delete(excluded, source)
		} else {
			excluded[source] = ids
		}
		raw, err := json.Marshal(excluded)
		if err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, `INSERT INTO config(key,value,updated_at) VALUES(?,?,datetime('now'))
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, mcpOptOutsKey, string(raw))
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return fmt.Errorf("MCP permission update affected %d rows", n)
		}
		return nil
	})
}
