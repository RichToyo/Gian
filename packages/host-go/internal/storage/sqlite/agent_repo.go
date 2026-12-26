package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type AgentRepo struct {
	db *DB
}

var _ storage.AgentRepo = (*AgentRepo)(nil)

func (r *AgentRepo) Create(ctx context.Context, agent storage.Agent) (storage.Agent, error) {
	if strings.TrimSpace(agent.Name) == "" || strings.TrimSpace(agent.PluginID) == "" {
		return storage.Agent{}, fmt.Errorf("%w: agent name and plugin_id are required", storage.ErrInvalid)
	}
	if agent.ID == "" {
		agent.ID = uuid.NewString()
	}
	if agent.Executor == "" {
		agent.Executor = agent.PluginID
	}
	if agent.HomeMode == "" {
		agent.HomeMode = "managed"
	}

	var created storage.Agent
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		enabled := 0
		if agent.Enabled {
			enabled = 1
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO agents (id, name, plugin_id, executor, enabled, home_mode, home_path, runtime_json, config_json, launch_json, sort_order)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, agent.ID, agent.Name, agent.PluginID, agent.Executor, enabled, agent.HomeMode,
			nullIfEmpty(agent.HomePath), nullIfEmpty(agent.RuntimeJSON), nullIfEmpty(agent.ConfigJSON), nullIfEmpty(agent.LaunchJSON), agent.SortOrder)
		if err != nil {
			return mapSQLiteErr(err)
		}
		created, err = getAgentRow(ctx, tx, agent.ID)
		return err
	})
	if err != nil {
		return storage.Agent{}, err
	}
	return created, nil
}

func (r *AgentRepo) Get(ctx context.Context, id string) (storage.Agent, error) {
	return getAgentRow(ctx, r.db.reader, id)
}

func getAgentRow(ctx context.Context, q queryRowContext, id string) (storage.Agent, error) {
	var a storage.Agent
	var enabled int
	var homePath, runtimeJSON, configJSON, launchJSON sql.NullString
	err := q.QueryRowContext(ctx, `
		SELECT id, name, plugin_id, executor, enabled, home_mode, home_path, runtime_json, config_json, launch_json, sort_order, created_at, updated_at
		FROM agents WHERE id = ?
	`, id).Scan(&a.ID, &a.Name, &a.PluginID, &a.Executor, &enabled, &a.HomeMode, &homePath, &runtimeJSON, &configJSON, &launchJSON, &a.SortOrder, &a.CreatedAt, &a.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return storage.Agent{}, storage.ErrNotFound
	}
	if err != nil {
		return storage.Agent{}, err
	}
	a.Enabled = enabled != 0
	a.HomePath = homePath.String
	a.RuntimeJSON = runtimeJSON.String
	a.ConfigJSON = configJSON.String
	a.LaunchJSON = launchJSON.String
	return a, nil
}

func (r *AgentRepo) List(ctx context.Context) ([]storage.Agent, error) {
	rows, err := r.db.reader.QueryContext(ctx, `
		SELECT id, name, plugin_id, executor, enabled, home_mode, home_path, runtime_json, config_json, launch_json, sort_order, created_at, updated_at
		FROM agents ORDER BY sort_order ASC, name ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []storage.Agent{}
	for rows.Next() {
		var a storage.Agent
		var enabled int
		var homePath, runtimeJSON, configJSON, launchJSON sql.NullString
		if err := rows.Scan(&a.ID, &a.Name, &a.PluginID, &a.Executor, &enabled, &a.HomeMode, &homePath, &runtimeJSON, &configJSON, &launchJSON, &a.SortOrder, &a.CreatedAt, &a.UpdatedAt); err != nil {
			return nil, err
		}
		a.Enabled = enabled != 0
		a.HomePath = homePath.String
		a.RuntimeJSON = runtimeJSON.String
		a.ConfigJSON = configJSON.String
		a.LaunchJSON = launchJSON.String
		out = append(out, a)
	}
	return out, rows.Err()
}

func (r *AgentRepo) Update(ctx context.Context, agent storage.Agent) (storage.Agent, error) {
	if strings.TrimSpace(agent.ID) == "" || strings.TrimSpace(agent.Name) == "" {
		return storage.Agent{}, fmt.Errorf("%w: agent id and name are required", storage.ErrInvalid)
	}
	var updated storage.Agent
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		enabled := 0
		if agent.Enabled {
			enabled = 1
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE agents
			SET name = ?, plugin_id = ?, executor = ?, enabled = ?, home_mode = ?,
				home_path = ?, runtime_json = ?, config_json = ?, launch_json = ?, sort_order = ?, updated_at = datetime('now')
			WHERE id = ?
		`, agent.Name, agent.PluginID, agent.Executor, enabled, agent.HomeMode,
			nullIfEmpty(agent.HomePath), nullIfEmpty(agent.RuntimeJSON), nullIfEmpty(agent.ConfigJSON), nullIfEmpty(agent.LaunchJSON), agent.SortOrder, agent.ID)
		if err != nil {
			return mapSQLiteErr(err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrNotFound
		}
		updated, err = getAgentRow(ctx, tx, agent.ID)
		return err
	})
	if err != nil {
		return storage.Agent{}, err
	}
	return updated, nil
}

func (r *AgentRepo) Delete(ctx context.Context, id string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM agents WHERE id = ?`, id)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrNotFound
		}
		return nil
	})
}

func nullIfEmpty(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}
