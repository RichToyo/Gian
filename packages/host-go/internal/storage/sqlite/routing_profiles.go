package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type RoutingProfileRepo struct{ db *DB }

var _ storage.RoutingProfileRepo = (*RoutingProfileRepo)(nil)

func (db *DB) RoutingProfiles() storage.RoutingProfileRepo { return &RoutingProfileRepo{db: db} }

func getRoutingProfile(ctx context.Context, q queryRowContext, id string) (storage.AgentRoutingProfile, error) {
	p := storage.DefaultRoutingProfile(id)
	var tags, difficulties string
	err := q.QueryRowContext(ctx, `SELECT agent_id,plan_label,pool_weight,pacing_mode,specialties,allowed_difficulties,max_effort,pa_delegation_enabled,exclusion_reason,low_water_ratio,updated_at FROM agent_routing_profiles WHERE agent_id=?`, id).Scan(&p.AgentID, &p.PlanLabel, &p.PoolWeight, &p.PacingMode, &tags, &difficulties, &p.MaxEffort, &p.PADelegationEnabled, &p.ExclusionReason, &p.LowWaterRatio, &p.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := getAgentRow(ctx, q, id); err != nil {
			return p, err
		}
		return p, nil
	}
	if err != nil {
		return p, err
	}
	if err := json.Unmarshal([]byte(tags), &p.Specialties); err != nil {
		return p, err
	}
	if err := json.Unmarshal([]byte(difficulties), &p.AllowedDifficulties); err != nil {
		return p, err
	}
	// Corrupt policy data must fail closed rather than re-enable delegation.
	if err := p.Validate(); err != nil {
		return p, err
	}
	return p, nil
}

func (r *RoutingProfileRepo) Get(ctx context.Context, id string) (storage.AgentRoutingProfile, error) {
	return getRoutingProfile(ctx, r.db.reader, id)
}

// List includes effective defaults and reads all profiles in one consistent snapshot.
func (r *RoutingProfileRepo) List(ctx context.Context) ([]storage.AgentRoutingProfile, error) {
	tx, err := r.db.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id FROM agents ORDER BY sort_order, name, id`)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	out := make([]storage.AgentRoutingProfile, 0, len(ids))
	for _, id := range ids {
		p, err := getRoutingProfile(ctx, tx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, tx.Commit()
}

func (r *RoutingProfileRepo) Put(ctx context.Context, p storage.AgentRoutingProfile) (storage.AgentRoutingProfile, error) {
	if err := p.Validate(); err != nil {
		return p, err
	}
	tags, _ := json.Marshal(p.Specialties)
	difficulties, _ := json.Marshal(p.AllowedDifficulties)
	var result storage.AgentRoutingProfile
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := getAgentRow(ctx, tx, p.AgentID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO agent_routing_profiles(agent_id,plan_label,pool_weight,pacing_mode,specialties,allowed_difficulties,max_effort,pa_delegation_enabled,exclusion_reason,low_water_ratio) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET plan_label=excluded.plan_label,pool_weight=excluded.pool_weight,pacing_mode=excluded.pacing_mode,specialties=excluded.specialties,allowed_difficulties=excluded.allowed_difficulties,max_effort=excluded.max_effort,pa_delegation_enabled=excluded.pa_delegation_enabled,exclusion_reason=excluded.exclusion_reason,low_water_ratio=excluded.low_water_ratio,updated_at=datetime('now')`, p.AgentID, p.PlanLabel, p.PoolWeight, p.PacingMode, string(tags), string(difficulties), p.MaxEffort, p.PADelegationEnabled, p.ExclusionReason, p.LowWaterRatio)
		if err != nil {
			return mapSQLiteErr(err)
		}
		result, err = getRoutingProfile(ctx, tx, p.AgentID)
		return err
	})
	return result, err
}

func (r *RoutingProfileRepo) Delete(ctx context.Context, id string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := getAgentRow(ctx, tx, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM agent_routing_profiles WHERE agent_id=?`, id)
		return err
	})
}
