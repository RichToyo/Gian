package session

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const unknownModelKey = "unknown:model"

// UsageSample mirrors packages/host/src/usage/recorder.ts UsageSample (P1-23).
type UsageSample struct {
	SourceKey     string
	SampleKey     string
	AgentID       *string
	AgentLabel    string
	PluginID      *string
	ModelID       *string
	Mode          string // "delta" | "cumulative" | "reset"
	HostTurn      string
	TurnStartedAt int64  // epoch ms
	OccurredAt    int64  // epoch ms
	ObservedAt    int64  // epoch ms
	TimeBasis     string // "provider" | "observed"
	Totals        UsageTotals
}

// UsageStore implements packages/host/src/usage/recorder.ts + @gian/shared/src/menubar.ts
// backed by migration 0005_usage_and_queue.sql and official_quota_snapshots (P1-23, P1-24, P2-04).
type UsageStore struct {
	db              *sqlite.DB
	writeMu         *sync.Mutex
	nowFn           func() time.Time
	loc             *time.Location
	hostStartedAtMs int64
}

const (
	officialQuotaFreshTTL = 15 * time.Minute
)

func NewUsageStore(ctx context.Context, db *sqlite.DB, writeMu *sync.Mutex) (*UsageStore, error) {
	if writeMu == nil {
		writeMu = &sync.Mutex{}
	}
	u := &UsageStore{
		db:              db,
		writeMu:         writeMu,
		nowFn:           func() time.Time { return time.Now() },
		loc:             time.Local,
		hostStartedAtMs: time.Now().UnixMilli(),
	}
	// P1-18: Initialize usage_tracking_state at manager startup (matching TS registerMenubarRoutes)
	// so the very first delta sample is never discarded!
	u.writeMu.Lock()
	tx, err := u.db.Writer().BeginTx(ctx, nil)
	if err == nil {
		_, err = u.ensureTrackingStateTx(ctx, tx, u.nowFn().UnixMilli())
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
	}
	u.writeMu.Unlock()
	if err != nil {
		return nil, err
	}
	return u, nil
}

// UsageSourceKey computes the deterministic source key matching packages/host/src/usage/recorder.ts.
func UsageSourceKey(pluginID string, configHome *string, nativeID string) string {
	b, _ := json.Marshal([]any{"local-usage-v1", pluginID, configHome, nativeID})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// BindSource records whether a native source starts at zero baseline (newly created) or anchor (reattached/forked).
func (u *UsageStore) BindSource(ctx context.Context, sourceKey string, isNew bool) error {
	nowMs := u.nowFn().UnixMilli()
	baseline := "anchor"
	if isNew {
		baseline = "zero"
	}
	u.writeMu.Lock()
	defer u.writeMu.Unlock()
	tx, err := u.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO usage_origins (source_key, baseline, bound_at) VALUES (?, ?, ?)`, sourceKey, baseline, nowMs)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE usage_origins SET baseline = 'anchor', bound_at = ? WHERE source_key = ?`, nowMs, sourceKey); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	_, _ = tx.ExecContext(ctx, `UPDATE usage_sources SET anchor_required = 1 WHERE source_key = ?`, sourceKey)
	return tx.Commit()
}

type trackingStateRow struct {
	generation int
	revision   int
	startedAt  int64
	clearedAt  *int64
}

func (u *UsageStore) ensureTrackingStateTx(ctx context.Context, tx *sql.Tx, nowMs int64) (trackingStateRow, error) {
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO usage_tracking_state (id, started_at) VALUES (1, ?)`, nowMs); err != nil {
		return trackingStateRow{}, err
	}
	var st trackingStateRow
	var cleared sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT generation, revision, started_at, cleared_at FROM usage_tracking_state WHERE id = 1`).Scan(&st.generation, &st.revision, &st.startedAt, &cleared); err != nil {
		return trackingStateRow{}, err
	}
	if cleared.Valid {
		v := cleared.Int64
		st.clearedAt = &v
	}
	return st, nil
}

func (u *UsageStore) readTrackingState(ctx context.Context, nowMs int64) (trackingStateRow, error) {
	var st trackingStateRow
	var cleared sql.NullInt64
	err := u.db.Reader().QueryRowContext(ctx, `SELECT generation, revision, started_at, cleared_at FROM usage_tracking_state WHERE id = 1`).Scan(&st.generation, &st.revision, &st.startedAt, &cleared)
	if errors.Is(err, sql.ErrNoRows) {
		u.writeMu.Lock()
		tx, txErr := u.db.Writer().BeginTx(ctx, nil)
		if txErr == nil {
			st, err = u.ensureTrackingStateTx(ctx, tx, nowMs)
			if err == nil {
				err = tx.Commit()
			} else {
				_ = tx.Rollback()
			}
		} else {
			err = txErr
		}
		u.writeMu.Unlock()
		return st, err
	}
	if err != nil {
		return trackingStateRow{}, err
	}
	if cleared.Valid {
		v := cleared.Int64
		st.clearedAt = &v
	}
	return st, nil
}

// RecordSample executes the exact UsageRecorder transaction: delta vs cumulative (absolute)
// high-water cursor subtraction, explicit reset epoch rotation, receipt deduplication,
// and cross-clear turn anchoring (P1-23).
func (u *UsageStore) RecordSample(ctx context.Context, sample UsageSample) error {
	if sample.Totals.TotalTokens < 0 || sample.OccurredAt < 0 || sample.ObservedAt < 0 || sample.TurnStartedAt < 0 {
		return fmt.Errorf("%w: negative usage counter or timestamp", ErrInvalidArgument)
	}
	if sample.TimeBasis == "" {
		sample.TimeBasis = "observed"
	}

	u.writeMu.Lock()
	defer u.writeMu.Unlock()

	tx, err := u.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	commitErr := func() error {
		initTs := sample.ObservedAt
		if sample.TurnStartedAt > 0 && sample.TurnStartedAt < initTs {
			initTs = sample.TurnStartedAt
		}
		if sample.OccurredAt > 0 && sample.OccurredAt < initTs {
			initTs = sample.OccurredAt
		}
		state, err := u.ensureTrackingStateTx(ctx, tx, initTs)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO usage_sources (source_key, agent_id, agent_label, plugin_id)
			VALUES (?, ?, ?, ?)
		`, sample.SourceKey, nullStrPtr(sample.AgentID), sample.AgentLabel, nullStrPtr(sample.PluginID)); err != nil {
			return err
		}
		var epoch string
		var anchorRequired int
		if err := tx.QueryRowContext(ctx, `SELECT epoch, anchor_required FROM usage_sources WHERE source_key = ?`, sample.SourceKey).Scan(&epoch, &anchorRequired); err != nil {
			return err
		}

		var boundAt sql.NullInt64
		var baseline sql.NullString
		_ = tx.QueryRowContext(ctx, `SELECT baseline, bound_at FROM usage_origins WHERE source_key = ?`, sample.SourceKey).Scan(&baseline, &boundAt)

		if sample.Mode == "reset" && boundAt.Valid && sample.OccurredAt < boundAt.Int64 {
			return nil
		}

		receiptEpoch := epoch
		if sample.Mode == "reset" {
			receiptEpoch = "reset"
		}
		modelKey := unknownModelKey
		if sample.ModelID != nil && *sample.ModelID != "" {
			modelKey = "model:" + *sample.ModelID
		}

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO usage_receipts (source_key, epoch, sample_key, model_key)
			VALUES (?, ?, ?, ?)
		`, sample.SourceKey, receiptEpoch, sample.SampleKey, modelKey)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil // exact duplicate receipt
		}

		if sample.Mode == "reset" {
			if _, err := tx.ExecContext(ctx, `UPDATE usage_sources SET epoch = ?, partial = 1 WHERE source_key = ?`, sample.SampleKey, sample.SourceKey); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO usage_origins (source_key, baseline, bound_at) VALUES (?, 'zero', ?)
				ON CONFLICT(source_key) DO UPDATE SET baseline = 'zero', bound_at = excluded.bound_at
			`, sample.SourceKey, sample.OccurredAt); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, `UPDATE usage_tracking_state SET revision = revision + 1 WHERE id = 1`)
			return err
		}

		totals := sample.Totals
		clearedThreshold := int64(-1)
		if state.clearedAt != nil {
			clearedThreshold = *state.clearedAt
		}
		include := sample.TurnStartedAt >= state.startedAt &&
			sample.TurnStartedAt > clearedThreshold &&
			sample.OccurredAt >= state.startedAt &&
			sample.OccurredAt <= sample.ObservedAt

		if sample.Mode == "cumulative" {
			var prevJSON string
			var prevOccurred int64
			prevErr := tx.QueryRowContext(ctx, `
				SELECT counters_json, occurred_at FROM usage_cursors
				WHERE source_key = ? AND epoch = ? AND model_key = ?
			`, sample.SourceKey, epoch, modelKey).Scan(&prevJSON, &prevOccurred)
			hasPrev := prevErr == nil
			if hasPrev && sample.OccurredAt < prevOccurred {
				return nil
			}
			if boundAt.Valid && sample.OccurredAt < boundAt.Int64 {
				return nil
			}
			var before UsageTotals
			if hasPrev {
				_ = json.Unmarshal([]byte(prevJSON), &before)
			}
			fromZero := !hasPrev && baseline.Valid && baseline.String == "zero" && boundAt.Int64 >= state.startedAt
			include = include && (fromZero || (hasPrev && anchorRequired == 0))

			if hasPrev && sample.Totals.TotalTokens < before.TotalTokens {
				// Unexplained decrease: retain high-water without adding bogus consumption.
				_, err = tx.ExecContext(ctx, `UPDATE usage_tracking_state SET revision = revision + 1 WHERE id = 1`)
				return err
			}

			totals = diffCumulativeTotals(sample.Totals, before, hasPrev, fromZero)

			curJSON, _ := json.Marshal(sample.Totals)
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO usage_cursors (source_key, epoch, model_key, counters_json, occurred_at, host_turn)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(source_key, epoch, model_key) DO UPDATE SET
					counters_json = excluded.counters_json,
					occurred_at = excluded.occurred_at,
					host_turn = excluded.host_turn
			`, sample.SourceKey, epoch, modelKey, string(curJSON), sample.OccurredAt, sample.HostTurn); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE usage_sources SET anchor_required = 0 WHERE source_key = ?`, sample.SourceKey); err != nil {
				return err
			}
		}

		if include {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO usage_samples (
					source_key, epoch, sample_key, model_key, model_id, generation,
					occurred_at, observed_at, time_basis, total_tokens,
					input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`, sample.SourceKey, epoch, sample.SampleKey, modelKey, nullStrPtr(sample.ModelID), state.generation,
				sample.OccurredAt, sample.ObservedAt, sample.TimeBasis, totals.TotalTokens,
				nullInt64Ptr(totals.InputTokens), nullInt64Ptr(totals.OutputTokens),
				nullInt64Ptr(totals.CacheReadTokens), nullInt64Ptr(totals.CacheWriteTokens),
				nullInt64Ptr(totals.ReasoningTokens)); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `UPDATE usage_tracking_state SET revision = revision + 1 WHERE id = 1`)
		return err
	}()
	if commitErr != nil {
		_ = tx.Rollback()
		return commitErr
	}
	return tx.Commit()
}

func diffCumulativeTotals(cur, prev UsageTotals, hasPrev, fromZero bool) UsageTotals {
	subPtr := func(c, p *int64) *int64 {
		if fromZero {
			return c
		}
		if c == nil || !hasPrev || p == nil || *c < *p {
			return nil
		}
		v := *c - *p
		return &v
	}
	var total int64
	if hasPrev {
		total = cur.TotalTokens - prev.TotalTokens
	} else if fromZero {
		total = cur.TotalTokens
	}
	return UsageTotals{
		TotalTokens:      total,
		InputTokens:      subPtr(cur.InputTokens, prev.InputTokens),
		OutputTokens:     subPtr(cur.OutputTokens, prev.OutputTokens),
		CacheReadTokens:  subPtr(cur.CacheReadTokens, prev.CacheReadTokens),
		CacheWriteTokens: subPtr(cur.CacheWriteTokens, prev.CacheWriteTokens),
		ReasoningTokens:  subPtr(cur.ReasoningTokens, prev.ReasoningTokens),
	}
}

// Summary builds an exact @gian/shared isUsageSummary-compliant UsageSummary
// using Host-local calendar boundaries (P1-23, P1-24).
func (u *UsageStore) Summary(ctx context.Context, mode, period string) (UsageSummary, error) {
	return u.SummaryAt(ctx, mode, period, u.nowFn())
}

func (u *UsageStore) SummaryAt(ctx context.Context, mode, period string, now time.Time) (UsageSummary, error) {
	tx, err := u.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return UsageSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()
	return u.summaryInTx(ctx, tx, mode, period, now)
}

// SummaryPair reads both today and selectedRange inside ONE consistent read-only SQLite
// snapshot transaction so menubar summaries never span different usage generations (P1-19).
func (u *UsageStore) SummaryPair(ctx context.Context, mode, period string, now time.Time) (UsageSummary, UsageSummary, error) {
	tx, err := u.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return UsageSummary{}, UsageSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()
	today, err := u.summaryInTx(ctx, tx, "calendar", "day", now)
	if err != nil {
		return UsageSummary{}, UsageSummary{}, err
	}
	selected, err := u.summaryInTx(ctx, tx, mode, period, now)
	if err != nil {
		return UsageSummary{}, UsageSummary{}, err
	}
	return today, selected, nil
}

func (u *UsageStore) readTrackingStateInTx(ctx context.Context, tx *sql.Tx, nowMs int64) (trackingStateRow, error) {
	var st trackingStateRow
	var cleared sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT generation, revision, started_at, cleared_at FROM usage_tracking_state WHERE id = 1`).Scan(&st.generation, &st.revision, &st.startedAt, &cleared)
	if errors.Is(err, sql.ErrNoRows) {
		return trackingStateRow{generation: 1, revision: 0, startedAt: nowMs}, nil
	}
	if err != nil {
		return trackingStateRow{}, err
	}
	if cleared.Valid {
		v := cleared.Int64
		st.clearedAt = &v
	}
	return st, nil
}

func (u *UsageStore) summaryInTx(ctx context.Context, tx *sql.Tx, mode, period string, now time.Time) (UsageSummary, error) {
	if mode != "calendar" && mode != "rolling" {
		return UsageSummary{}, fmt.Errorf("%w: invalid mode %q", ErrInvalidArgument, mode)
	}
	if period != "day" && period != "week" && period != "month" {
		return UsageSummary{}, fmt.Errorf("%w: invalid period %q", ErrInvalidArgument, period)
	}

	localNow := now.In(u.loc)
	asOf := localNow.UnixMilli()
	state, err := u.readTrackingStateInTx(ctx, tx, asOf)
	if err != nil {
		return UsageSummary{}, err
	}

	fromTime, buckets := buildLocalWindowAndBuckets(localNow, mode, period, state.startedAt)
	fromMs := fromTime.UnixMilli()

	rows, err := tx.QueryContext(ctx, `
		SELECT us.occurred_at, us.total_tokens, us.input_tokens, us.output_tokens,
		       us.cache_read_tokens, us.cache_write_tokens, us.reasoning_tokens,
		       us.model_id, src.agent_id, COALESCE(src.agent_label, ''), src.plugin_id
		FROM usage_samples us
		LEFT JOIN usage_sources src ON src.source_key = us.source_key
		WHERE us.generation = ? AND us.occurred_at >= ? AND us.occurred_at <= ?
		ORDER BY us.occurred_at ASC
	`, state.generation, fromMs, asOf)
	if err != nil {
		return UsageSummary{}, err
	}
	defer rows.Close()

	totals := UsageTotals{}
	hasAny := false
	agentGroups := map[string]*UsageGroup{}
	modelGroups := map[string]*UsageGroup{}

	addTotals := func(dst *UsageTotals, total int64, inT, outT, crT, cwT, rT sql.NullInt64) {
		dst.TotalTokens += total
		addNull := func(target **int64, val sql.NullInt64) {
			if !val.Valid {
				return
			}
			if *target == nil {
				v := val.Int64
				*target = &v
			} else {
				*(*target) += val.Int64
			}
		}
		addNull(&dst.InputTokens, inT)
		addNull(&dst.OutputTokens, outT)
		addNull(&dst.CacheReadTokens, crT)
		addNull(&dst.CacheWriteTokens, cwT)
		addNull(&dst.ReasoningTokens, rT)
	}

	for rows.Next() {
		var occ int64
		var total int64
		var inT, outT, crT, cwT, rT sql.NullInt64
		var modelID, agentID, pluginID sql.NullString
		var agentLabel string
		if err := rows.Scan(&occ, &total, &inT, &outT, &crT, &cwT, &rT, &modelID, &agentID, &agentLabel, &pluginID); err != nil {
			return UsageSummary{}, err
		}
		hasAny = true
		addTotals(&totals, total, inT, outT, crT, cwT, rT)

		// Assign sample to its exact bucket [from, to) (or last bucket if occ == asOf).
		for i := range buckets {
			isLast := i == len(buckets)-1
			if occ >= buckets[i].From && (occ < buckets[i].To || (isLast && occ <= buckets[i].To)) {
				if buckets[i].Tokens == nil {
					v := total
					buckets[i].Tokens = &v
				} else {
					*buckets[i].Tokens += total
				}
				if buckets[i].Coverage == "no_data" {
					buckets[i].Coverage = "complete"
				}
				break
			}
		}

		// Group by Agent.
		agKey := "unknown"
		var agIDPtr *string
		if agentID.Valid && agentID.String != "" {
			agKey = "agent:" + agentID.String
			v := agentID.String
			agIDPtr = &v
		}
		agLabel := agentLabel
		// Never merge agentless usage across providers.
		agKey = pluginID.String + ":" + agKey
		if agLabel == "" {
			agLabel = "Unknown Agent"
		}
		var plugPtr *string
		if pluginID.Valid && pluginID.String != "" {
			v := pluginID.String
			plugPtr = &v
		}
		ag, ok := agentGroups[agKey]
		if !ok {
			ag = &UsageGroup{ID: agIDPtr, Label: agLabel, PluginID: plugPtr}
			agentGroups[agKey] = ag
		}
		addTotals(&ag.UsageTotals, total, inT, outT, crT, cwT, rT)

		// Group by Model.
		mKey := "unknown"
		var mIDPtr *string
		mLabel := "Unknown Model"
		if modelID.Valid && modelID.String != "" {
			mKey = "model:" + modelID.String
			v := modelID.String
			mIDPtr = &v
			mLabel = modelID.String
		}
		mKey = pluginID.String + ":" + mKey
		mg, ok := modelGroups[mKey]
		if !ok {
			mg = &UsageGroup{ID: mIDPtr, Label: mLabel, PluginID: plugPtr}
			modelGroups[mKey] = mg
		}
		addTotals(&mg.UsageTotals, total, inT, outT, crT, cwT, rT)
	}
	if err := rows.Err(); err != nil {
		return UsageSummary{}, err
	}

	byAgent := make([]UsageGroup, 0, len(agentGroups))
	for _, g := range agentGroups {
		byAgent = append(byAgent, *g)
	}
	slices.SortFunc(byAgent, func(a, b UsageGroup) int {
		if a.TotalTokens != b.TotalTokens {
			if a.TotalTokens > b.TotalTokens {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Label, b.Label)
	})

	byModel := make([]UsageGroup, 0, len(modelGroups))
	for _, g := range modelGroups {
		byModel = append(byModel, *g)
	}
	slices.SortFunc(byModel, func(a, b UsageGroup) int {
		if a.TotalTokens != b.TotalTokens {
			if a.TotalTokens > b.TotalTokens {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Label, b.Label)
	})

	cov := "complete"
	if !hasAny && state.startedAt > fromMs {
		cov = "no_data"
	} else if state.startedAt > fromMs {
		cov = "partial"
	}

	tzName := u.loc.String()
	if tzName == "" || tzName == "Local" {
		tzName = time.Now().Location().String()
		if tzName == "" {
			tzName = "UTC"
		}
	}

	return UsageSummary{
		UsageTotals:       totals,
		Selection:         UsageSelection{Mode: mode, Period: period},
		From:              fromMs,
		To:                asOf,
		Timezone:          tzName,
		AsOf:              asOf,
		TrackingStartedAt: state.startedAt,
		Generation:        state.generation,
		Revision:          state.revision,
		Coverage:          cov,
		ByAgent:           byAgent,
		ByModel:           byModel,
		Buckets:           buckets,
	}, nil
}

// includeActiveUsage is an opt-in wire projection. The v1 guards enforce
// exact keys, and cumulative cursor JSON must keep native counters only.
func (s *UsageSummary) includeActiveUsage() {
	active := func(t *UsageTotals) {
		n := t.TotalTokens
		if t.CacheReadTokens != nil {
			n = max(0, n-*t.CacheReadTokens)
		}
		t.ActiveTokens = &n
	}
	add := func(dst **int64, src *int64) {
		if src == nil {
			return
		}
		if *dst == nil {
			*dst = new(int64)
		}
		**dst += *src
	}
	active(&s.UsageTotals)
	for i := range s.ByModel {
		active(&s.ByModel[i].UsageTotals)
	}
	groups := make(map[string]*UsageGroup)
	for i := range s.ByAgent {
		g := &s.ByAgent[i]
		active(&g.UsageTotals)
		key := "unknown"
		if g.PluginID != nil {
			key = *g.PluginID
		}
		p := groups[key]
		if p == nil {
			p = &UsageGroup{ID: g.PluginID, PluginID: g.PluginID, Label: key}
			groups[key] = p
		}
		p.TotalTokens += g.TotalTokens
		add(&p.InputTokens, g.InputTokens)
		add(&p.OutputTokens, g.OutputTokens)
		add(&p.CacheReadTokens, g.CacheReadTokens)
		add(&p.CacheWriteTokens, g.CacheWriteTokens)
		add(&p.ReasoningTokens, g.ReasoningTokens)
		add(&p.ActiveTokens, g.ActiveTokens)
	}
	providers := make([]UsageGroup, 0, len(groups))
	for _, g := range groups {
		providers = append(providers, *g)
	}
	slices.SortFunc(providers, func(a, b UsageGroup) int { return strings.Compare(a.Label, b.Label) })
	s.ByProvider = &providers
}

// buildLocalWindowAndBuckets generates Host-local calendar or rolling start time
// and contiguous buckets whose endpoints chain exactly from -> to (required by isUsageSummary!).
// Calendar week/month buckets advance via local calendar-day arithmetic (AddDate) to handle DST cleanly (P1-18).
func buildLocalWindowAndBuckets(localNow time.Time, mode, period string, trackingStartedAt int64) (time.Time, []UsageBucket) {
	loc := localNow.Location()
	var start time.Time
	var step time.Duration
	calendarDaily := false

	if mode == "rolling" {
		switch period {
		case "day":
			start = localNow.Add(-24 * time.Hour)
			step = time.Hour
		case "week":
			start = localNow.Add(-7 * 24 * time.Hour)
			step = 24 * time.Hour
		default:
			start = localNow.Add(-30 * 24 * time.Hour)
			step = 24 * time.Hour
		}
	} else {
		y, m, d := localNow.Date()
		startOfDay := time.Date(y, m, d, 0, 0, 0, 0, loc)
		switch period {
		case "day":
			start = startOfDay
			step = time.Hour
		case "week":
			offset := (int(localNow.Weekday()) + 6) % 7
			start = startOfDay.AddDate(0, 0, -offset)
			calendarDaily = true
		default:
			start = time.Date(y, m, 1, 0, 0, 0, 0, loc)
			calendarDaily = true
		}
	}

	fromMs := start.UnixMilli()
	toMs := localNow.UnixMilli()
	if toMs < fromMs {
		fromMs = toMs
	}

	var buckets []UsageBucket
	if calendarDaily {
		curTime := start
		for curTime.UnixMilli() < toMs {
			nextTime := curTime.AddDate(0, 0, 1)
			cur := curTime.UnixMilli()
			next := nextTime.UnixMilli()
			if next > toMs {
				next = toMs
			}
			var zero int64 = 0
			cov := "complete"
			var tok *int64 = &zero
			if next <= trackingStartedAt {
				cov = "no_data"
				tok = nil
			}
			buckets = append(buckets, UsageBucket{
				From:     cur,
				To:       next,
				Tokens:   tok,
				Coverage: cov,
			})
			curTime = nextTime
		}
	} else {
		stepMs := step.Milliseconds()
		cur := fromMs
		for cur < toMs {
			next := cur + stepMs
			if next > toMs {
				next = toMs
			}
			var zero int64 = 0
			cov := "complete"
			var tok *int64 = &zero
			if next <= trackingStartedAt {
				cov = "no_data"
				tok = nil
			}
			buckets = append(buckets, UsageBucket{
				From:     cur,
				To:       next,
				Tokens:   tok,
				Coverage: cov,
			})
			cur = next
		}
	}
	if len(buckets) == 0 {
		var zero int64 = 0
		buckets = []UsageBucket{{From: fromMs, To: toMs, Tokens: &zero, Coverage: "complete"}}
	}
	return start, buckets
}

// Clear matches packages/host/src/usage/recorder.ts clear() verbatim (P1-23):
// binds idempotencyKey to expectedGeneration (returning GENERATION_CONFLICT if reused with
// a different generation!), deletes visible samples, marks sources anchor_required=1,
// and advances generation + revision atomically.
func (u *UsageStore) Clear(ctx context.Context, expectedGeneration int, idempotencyKey string) (int, error) {
	if expectedGeneration < 1 || idempotencyKey == "" || len(idempotencyKey) > 128 {
		return 0, fmt.Errorf("%w: generation >= 1 and valid idempotencyKey are required", ErrInvalidArgument)
	}
	nowMs := u.nowFn().UnixMilli()

	u.writeMu.Lock()
	defer u.writeMu.Unlock()

	tx, err := u.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}

	var prevExpected, prevResult int
	err = tx.QueryRowContext(ctx, `SELECT expected_generation, result_generation FROM usage_clear_requests WHERE request_key = ?`, idempotencyKey).Scan(&prevExpected, &prevResult)
	if err == nil {
		_ = tx.Rollback()
		if prevExpected != expectedGeneration {
			return prevResult, ErrGenerationConflict
		}
		return prevResult, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		_ = tx.Rollback()
		return 0, err
	}

	state, err := u.ensureTrackingStateTx(ctx, tx, nowMs)
	if err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if state.generation != expectedGeneration {
		_ = tx.Rollback()
		return state.generation, ErrGenerationConflict
	}

	nextGen := state.generation + 1
	if _, err := tx.ExecContext(ctx, `DELETE FROM usage_samples`); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE usage_sources SET anchor_required = 1`); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE usage_tracking_state
		SET generation = generation + 1, revision = revision + 1, started_at = ?, cleared_at = ?
		WHERE id = 1
	`, nowMs, nowMs); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO usage_clear_requests (request_key, expected_generation, result_generation)
		VALUES (?, ?, ?)
	`, idempotencyKey, expectedGeneration, nextGen); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return nextGen, nil
}

// SaveOfficialQuotaSnapshot persists a normalized account.quota.read result into official_quota_snapshots.
func (u *UsageStore) SaveOfficialQuotaSnapshot(ctx context.Context, agentID string, res proxy.AccountQuotaReadResult) error {
	if agentID == "" {
		return fmt.Errorf("%w: agent_id is required", ErrInvalidArgument)
	}
	windows := res.Windows
	if windows == nil {
		windows = []proxy.QuotaWindow{}
	}
	balances := res.Balances
	if balances == nil {
		balances = []proxy.QuotaBalance{}
	}
	winJSON, err := json.Marshal(windows)
	if err != nil {
		return err
	}
	balJSON, err := json.Marshal(balances)
	if err != nil {
		return err
	}
	nowStr := u.nowFn().UTC().Format(time.RFC3339)
	u.writeMu.Lock()
	_, err = u.db.Writer().ExecContext(ctx, `
		INSERT INTO official_quota_snapshots (agent_id, status, auth_revision, error_code, windows_json, balances_json, observed_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(agent_id) DO UPDATE SET
			status = excluded.status,
			auth_revision = excluded.auth_revision,
			error_code = excluded.error_code,
			windows_json = excluded.windows_json,
			balances_json = excluded.balances_json,
			observed_at = excluded.observed_at,
			updated_at = excluded.updated_at
	`, agentID, res.Status, nullStrPtr(res.AuthRevision), nullStrPtr(res.Error), string(winJSON), string(balJSON), nowStr, nowStr)
	u.writeMu.Unlock()
	return err
}

// ListOfficialQuotaSnapshots aggregates persisted snapshots by account into the exact
// @gian/shared isOfficialQuotaSnapshot format ({ asOf, accounts: OfficialQuotaAccount[] }) (P1-24).
func (u *UsageStore) ListOfficialQuotaSnapshots(ctx context.Context) (OfficialQuotaSnapshot, error) {
	agents, err := u.db.Agents().List(ctx)
	if err != nil {
		return OfficialQuotaSnapshot{}, err
	}
	agentByID := make(map[string]storage.Agent, len(agents))
	for _, a := range agents {
		agentByID[a.ID] = a
	}

	rows, err := u.db.Reader().QueryContext(ctx, `
		SELECT agent_id, status, auth_revision, error_code, windows_json, balances_json, observed_at
		FROM official_quota_snapshots
		ORDER BY observed_at DESC, agent_id ASC
	`)
	if err != nil {
		return OfficialQuotaSnapshot{}, err
	}
	defer rows.Close()

	nowMs := u.nowFn().UnixMilli()
	byAccount := map[string]*OfficialQuotaAccount{}
	accountOrder := []string{}

	for rows.Next() {
		var agentID, status, winJSON, balJSON, observedAt string
		var authRev, errCode sql.NullString
		if err := rows.Scan(&agentID, &status, &authRev, &errCode, &winJSON, &balJSON, &observedAt); err != nil {
			return OfficialQuotaSnapshot{}, err
		}
		if status == "excluded" {
			continue
		}
		ag, exists := agentByID[agentID]
		if !exists || !ag.Enabled {
			continue
		}
		pluginID, label := ag.PluginID, ag.Name

		// Group agents sharing the same (pluginId, authRevision) into one aggregated OfficialQuotaAccount.
		accountKey := pluginID + ":" + agentID
		if authRev.Valid && authRev.String != "" {
			accountKey = pluginID + ":" + authRev.String[:min(16, len(authRev.String))]
		}

		if existing, ok := byAccount[accountKey]; ok {
			existing.AgentIDs = append(existing.AgentIDs, agentID)
			continue
		}

		var rawWindows []proxy.QuotaWindow
		var rawBalances []proxy.QuotaBalance
		_ = json.Unmarshal([]byte(winJSON), &rawWindows)
		_ = json.Unmarshal([]byte(balJSON), &rawBalances)

		windows := make([]OfficialQuotaWindow, 0, len(rawWindows))
		for _, w := range rawWindows {
			windows = append(windows, OfficialQuotaWindow{
				ID:                    w.ID,
				Label:                 w.Label,
				UsedRatio:             w.UsedRatio,
				ResetAt:               w.ResetAt,
				WindowDurationMinutes: w.WindowDurationMinutes,
			})
		}
		balances := make([]OfficialQuotaBalance, 0, len(rawBalances))
		for _, b := range rawBalances {
			balances = append(balances, OfficialQuotaBalance{
				Currency: b.Currency,
				Total:    b.Total,
				Granted:  b.Granted,
				ToppedUp: b.ToppedUp,
			})
		}

		switch status {
		case "ok", "ready":
			status = "ready"
		case "unverified", "loading", "stale", "auth_required", "unsupported", "not_implemented", "error":
		default:
			status = "error"
		}

		elig := "eligible"
		freshness := "fresh"
		if status == "auth_required" {
			elig = "auth_required"
			windows = []OfficialQuotaWindow{}
			balances = []OfficialQuotaBalance{}
		} else if status == "unsupported" {
			elig = "unsupported"
			windows = []OfficialQuotaWindow{}
			balances = []OfficialQuotaBalance{}
		} else if status == "unverified" || status == "not_implemented" {
			elig = status
			freshness = "none"
			windows = []OfficialQuotaWindow{}
			balances = []OfficialQuotaBalance{}
		} else if status == "stale" {
			freshness = "stale"
		}

		var errPtr *string
		if errCode.Valid && errCode.String != "" {
			v := errCode.String
			switch v {
			case "unavailable", "auth_required", "rate_limited", "timeout", "invalid_response":
			default:
				v = "unavailable"
			}
			errPtr = &v
		}
		fetchedMs := parseSQLiteTimestampMs(observedAt)
		// P1-19: Reconcile persisted quota freshness against snapshot age AND Host restart boundary.
		// Note: observedAt is RFC3339 (second precision), so compare at second granularity for restart check.
		hostStartSecMs := (u.hostStartedAtMs / 1000) * 1000
		if status == "ready" && (nowMs-fetchedMs >= officialQuotaFreshTTL.Milliseconds() || fetchedMs <= 0 || fetchedMs > nowMs || fetchedMs < hostStartSecMs) {
			status = "stale"
			freshness = "stale"
		}
		acc := &OfficialQuotaAccount{
			AccountKey:  accountKey,
			AgentIDs:    []string{agentID},
			PluginID:    pluginID,
			Label:       label,
			Eligibility: elig,
			Status:      status,
			FetchedAt:   &fetchedMs,
			Freshness:   freshness,
			Error:       errPtr,
			Windows:     windows,
			Balances:    balances,
		}
		if proxy.CanonicalProviderID(pluginID) == "io.gian.antigravity" {
			acc.Source = "cli"
		}
		byAccount[accountKey] = acc
		accountOrder = append(accountOrder, accountKey)
	}
	if err := rows.Err(); err != nil {
		return OfficialQuotaSnapshot{}, err
	}

	accounts := make([]OfficialQuotaAccount, 0, len(accountOrder))
	for _, k := range accountOrder {
		accounts = append(accounts, *byAccount[k])
	}
	return OfficialQuotaSnapshot{
		AsOf:     nowMs,
		Accounts: accounts,
	}, nil
}

func nullStrPtr(p *string) sql.NullString {
	if p == nil || *p == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: *p, Valid: true}
}

func nullInt64Ptr(p *int64) sql.NullInt64 {
	if p == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *p, Valid: true}
}
