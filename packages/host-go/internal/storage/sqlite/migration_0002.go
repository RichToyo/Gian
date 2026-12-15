package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type migratedInboxRow struct {
	item              storage.InboxItemPublic
	readGeneration    sql.NullInt64
	skippedVersion    sql.NullString
	legacyPayloadJSON sql.NullString
}

// repairAndUpgradeInboxItems upgrades and repairs inbox_items transactionally across ALL
// v2 schema origins:
//   - fresh 0001_init.sql / parent e3da3041 (kind, payload_json, read, terminal)
//   - parent 9b493efa (source_kind, unread, read_at, display_json, actions_json; no read_generation/legacy_payload_json)
//   - parent 307867c1 (source_kind, read_generation; no legacy_payload_json; possibly raw/unstripped display_json)
//   - current HEAD schema (idempotent repair pass)
//
// Guarantees enforced on every row before commit:
//   - P1-2: Public display_json is ALWAYS strictly reconstructed from allowlisted fields only
//     (never passing raw legacy objects through unchanged); any stripped or converted source
//     payload is preserved verbatim in legacy_payload_json.
//   - P2-1: Non-NULL source payloads (including "" and whitespace-only strings) are preserved
//     verbatim in legacy_payload_json whenever conversion or stripping occurs.
//   - P2-2: unread/read_at/read_generation metadata are normalized strictly consistently so
//     ReadSnapshot, LookupAttentionControl, and Upsert always agree 100%.
//   - Terminal rows (terminal=1, status='pending') are mapped to terminal status 'resolved'.
//   - Every migrated row passes storage.ValidateInboxItemPublic before committing.
func repairAndUpgradeInboxItems(ctx context.Context, tx *sql.Tx) error {
	cols, err := tableColumnSet(ctx, tx, "inbox_items")
	if err != nil {
		return fmt.Errorf("inspect inbox_items columns: %w", err)
	}

	var migrated []migratedInboxRow
	switch {
	case cols["source_kind"]:
		migrated, err = readInboxRowsModernOrPartial(ctx, tx, cols)
	case cols["kind"]:
		migrated, err = readInboxRowsE3da3041(ctx, tx)
	default:
		return fmt.Errorf("unrecognized inbox_items schema (missing both source_kind and kind)")
	}
	if err != nil {
		return err
	}

	// Validate EVERY migrated row against @gian/shared InboxItemPublic invariants BEFORE commit!
	for _, row := range migrated {
		if err := storage.ValidateInboxItemPublic(row.item); err != nil {
			return fmt.Errorf("migrated inbox row %q failed validation: %w", row.item.ID, err)
		}
	}

	if _, err := tx.ExecContext(ctx, `
		CREATE TABLE inbox_items_v2 (
			id                  TEXT PRIMARY KEY,
			source_kind         TEXT NOT NULL,
			status              TEXT NOT NULL DEFAULT 'pending',
			generation          INTEGER NOT NULL DEFAULT 1,
			revision            INTEGER NOT NULL DEFAULT 1,
			unread              INTEGER NOT NULL DEFAULT 1,
			read_at             TEXT,
			read_generation     INTEGER,
			title               TEXT NOT NULL DEFAULT '',
			summary             TEXT NOT NULL DEFAULT '',
			target_json         TEXT NOT NULL,
			display_json        TEXT NOT NULL,
			actions_json        TEXT NOT NULL DEFAULT '[]',
			skipped_version     TEXT,
			legacy_payload_json TEXT,
			created_at          TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
			closed_at           TEXT
		);
	`); err != nil {
		return fmt.Errorf("create inbox_items_v2: %w", err)
	}

	for _, row := range migrated {
		actionsJSON, err := json.Marshal(row.item.Actions)
		if err != nil {
			return fmt.Errorf("marshal migrated actions for %q: %w", row.item.ID, err)
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO inbox_items_v2 (
				id, source_kind, status, generation, revision, unread, read_at, read_generation,
				title, summary, target_json, display_json, actions_json, skipped_version,
				legacy_payload_json, created_at, updated_at, closed_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			row.item.ID,
			row.item.SourceKind,
			row.item.Status,
			row.item.Generation,
			row.item.Revision,
			boolToInt(row.item.Unread),
			nullStrPtr(row.item.ReadAt),
			row.readGeneration,
			row.item.Title,
			row.item.Summary,
			string(row.item.Target),
			string(row.item.Display),
			string(actionsJSON),
			row.skippedVersion,
			row.legacyPayloadJSON,
			row.item.CreatedAt,
			row.item.UpdatedAt,
			nullStrPtr(row.item.ClosedAt),
		); err != nil {
			return fmt.Errorf("insert migrated inbox row %q: %w", row.item.ID, err)
		}
	}

	for _, stmt := range []string{
		`DROP INDEX IF EXISTS idx_inbox_items_status;`,
		`DROP TABLE inbox_items;`,
		`ALTER TABLE inbox_items_v2 RENAME TO inbox_items;`,
		`CREATE INDEX IF NOT EXISTS idx_inbox_items_status ON inbox_items(status, unread, updated_at DESC);`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("swap inbox_items_v2: %w", err)
		}
	}
	return nil
}

func tableColumnSet(ctx context.Context, tx *sql.Tx, table string) (map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info(%s);`, table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var (
			cid       int
			name      string
			colType   string
			notNull   int
			dfltValue sql.NullString
			pk        int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	return cols, rows.Err()
}

// readInboxRowsModernOrPartial handles 9b493efa (no read_generation/legacy_payload_json),
// 307867c1 (has read_generation, no legacy_payload_json), and current HEAD schemas.
func readInboxRowsModernOrPartial(ctx context.Context, tx *sql.Tx, cols map[string]bool) ([]migratedInboxRow, error) {
	readGenExpr := "NULL"
	if cols["read_generation"] {
		readGenExpr = "read_generation"
	}
	legacyExpr := "NULL"
	if cols["legacy_payload_json"] {
		legacyExpr = "legacy_payload_json"
	}
	query := fmt.Sprintf(`
		SELECT id, source_kind, status, generation, revision, unread, read_at, %s,
			title, summary, target_json, display_json, actions_json, skipped_version,
			%s, created_at, updated_at, closed_at
		FROM inbox_items
	`, readGenExpr, legacyExpr)

	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("read modern/partial inbox_items: %w", err)
	}
	defer rows.Close()

	hasReadGenCol := cols["read_generation"]
	var out []migratedInboxRow
	for rows.Next() {
		var (
			item           storage.InboxItemPublic
			unreadInt      int
			readAt         sql.NullString
			existingReadG  sql.NullInt64
			targetStr      string
			displayVal     sql.NullString
			actionsStr     string
			skippedVersion sql.NullString
			existingLegacy sql.NullString
			closedAt       sql.NullString
		)
		if err := rows.Scan(
			&item.ID, &item.SourceKind, &item.Status, &item.Generation, &item.Revision,
			&unreadInt, &readAt, &existingReadG, &item.Title, &item.Summary, &targetStr,
			&displayVal, &actionsStr, &skippedVersion, &existingLegacy,
			&item.CreatedAt, &item.UpdatedAt, &closedAt,
		); err != nil {
			return nil, err
		}
		if item.Generation < 1 {
			item.Generation = 1
		}
		if item.Revision < 1 {
			item.Revision = 1
		}
		item.SourceKind = normalizeLegacySourceKind(item.SourceKind)
		item.ClosedAt = ptrFromNull(closedAt)
		// Round 6 P2-1: An e3da3041 row with terminal=1, status='pending' upgraded through
		// 307867c1 retained a non-empty closed_at while losing the terminal column. Treat
		// non-empty closed_at as terminal so historical upgrades converge identically to
		// direct e3da3041 -> HEAD (status='resolved', terminal=true).
		legacyTerminal := item.ClosedAt != nil && strings.TrimSpace(*item.ClosedAt) != ""
		item.Status = normalizeLegacyStatus(item.Status, legacyTerminal)
		if item.Status == "pending" {
			item.ClosedAt = nil
		} else if !legacyTerminal {
			ts := item.UpdatedAt
			item.ClosedAt = &ts
		}

		// P2-2: Strictly normalize unread / read_at / read_generation consistency so
		// ReadSnapshot, LookupAttentionControl, and Upsert ALWAYS agree 100%!
		var readGen sql.NullInt64
		hasReadAt := readAt.Valid && strings.TrimSpace(readAt.String) != ""
		if hasReadGenCol {
			// When read_generation column exists, a row is read iff read_at is non-empty AND
			// read_generation == generation (matching packages/host/src/inbox/service.ts:1144).
			if hasReadAt && existingReadG.Valid && int(existingReadG.Int64) == item.Generation {
				ts := readAt.String
				item.ReadAt = &ts
				readGen = sql.NullInt64{Int64: int64(item.Generation), Valid: true}
				item.Unread = false
			} else {
				item.ReadAt = nil
				readGen = sql.NullInt64{}
				item.Unread = true
			}
		} else {
			// 9b493efa schema lacked read_generation: derive read state strictly from read_at.
			if hasReadAt {
				ts := readAt.String
				item.ReadAt = &ts
				readGen = sql.NullInt64{Int64: int64(item.Generation), Valid: true}
				item.Unread = false
			} else {
				item.ReadAt = nil
				readGen = sql.NullInt64{}
				item.Unread = true
			}
		}

		target, display, preservedLegacy := reconstructPublicTargetAndDisplay(
			item.ID, item.SourceKind, targetStr, displayVal, ptrFromNull(skippedVersion),
		)
		// Preserve any previously captured legacy_payload_json on idempotent reruns.
		if existingLegacy.Valid {
			preservedLegacy = existingLegacy
		}
		item.Target = target
		item.Display = display

		var actions []string
		if err := json.Unmarshal([]byte(actionsStr), &actions); err != nil || actions == nil {
			actions = []string{}
		}
		item.Actions = filterValidInboxActions(actions)

		out = append(out, migratedInboxRow{
			item:              item,
			readGeneration:    readGen,
			skippedVersion:    skippedVersion,
			legacyPayloadJSON: preservedLegacy,
		})
	}
	return out, rows.Err()
}

func readInboxRowsE3da3041(ctx context.Context, tx *sql.Tx) ([]migratedInboxRow, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, generation, revision, kind, status, read, terminal,
			target_json, payload_json, skipped_version, created_at, updated_at
		FROM inbox_items
	`)
	if err != nil {
		return nil, fmt.Errorf("read e3da3041 inbox_items: %w", err)
	}
	defer rows.Close()

	var out []migratedInboxRow
	for rows.Next() {
		var (
			id             string
			gen            int
			rev            int
			kind           string
			status         string
			readInt        int
			termInt        int
			targetStr      string
			payloadVal     sql.NullString
			skippedVersion sql.NullString
			createdAt      string
			updatedAt      string
		)
		if err := rows.Scan(
			&id, &gen, &rev, &kind, &status, &readInt, &termInt,
			&targetStr, &payloadVal, &skippedVersion, &createdAt, &updatedAt,
		); err != nil {
			return nil, err
		}
		if gen < 1 {
			gen = 1
		}
		if rev < 1 {
			rev = 1
		}
		sourceKind := normalizeLegacySourceKind(kind)
		// Preserve terminal semantics when parent row had terminal=1 and status='pending'.
		normStatus := normalizeLegacyStatus(status, termInt != 0)

		var readAt *string
		var readGen sql.NullInt64
		unread := true
		if readInt != 0 {
			ts := updatedAt
			readAt = &ts
			readGen = sql.NullInt64{Int64: int64(gen), Valid: true}
			unread = false
		}

		var closedAt *string
		if normStatus != "pending" {
			ts := updatedAt
			closedAt = &ts
		}

		target, display, preservedLegacy := reconstructPublicTargetAndDisplay(
			id, sourceKind, targetStr, payloadVal, ptrFromNull(skippedVersion),
		)

		out = append(out, migratedInboxRow{
			item: storage.InboxItemPublic{
				ID:         id,
				SourceKind: sourceKind,
				Status:     normStatus,
				Generation: gen,
				Revision:   rev,
				Unread:     unread,
				ReadAt:     readAt,
				Title:      "",
				Summary:    "",
				Target:     target,
				Display:    display,
				Actions:    []string{},
				CreatedAt:  createdAt,
				UpdatedAt:  updatedAt,
				ClosedAt:   closedAt,
			},
			readGeneration:    readGen,
			skippedVersion:    skippedVersion,
			legacyPayloadJSON: preservedLegacy,
		})
	}
	return out, rows.Err()
}

func normalizeLegacySourceKind(kind string) string {
	switch strings.TrimSpace(kind) {
	case "session.question", "session.approval", "system.repair",
		"system.pairing", "product.update", "schedule.confirmation":
		return strings.TrimSpace(kind)
	case "pairing":
		return "system.pairing"
	case "repair", "system_repair":
		return "system.repair"
	case "update":
		return "product.update"
	case "approval":
		return "session.approval"
	case "question":
		return "session.question"
	case "schedule_confirmation":
		return "schedule.confirmation"
	default:
		return "system.repair"
	}
}

func normalizeLegacyStatus(status string, terminal bool) string {
	s := strings.TrimSpace(status)
	switch s {
	case "resolved", "rejected", "cancelled", "expired":
		return s
	case "pending":
		if terminal {
			return "resolved"
		}
		return "pending"
	default:
		if terminal {
			return "resolved"
		}
		return "pending"
	}
}

func filterValidInboxActions(actions []string) []string {
	valid := map[string]bool{
		"open": true, "answer": true, "cancel": true, "approve": true,
		"reject": true, "skip_version": true, "retry": true,
	}
	out := make([]string, 0, len(actions))
	for _, a := range actions {
		if valid[a] {
			out = append(out, a)
		}
	}
	return out
}

// reconstructPublicTargetAndDisplay NEVER passes raw legacy objects through unchanged (P1-2).
// It strictly reconstructs both target_json and display_json from the explicitly allowlisted
// public fields in packages/shared/src/inbox.ts, stripping any unknown/private keys.
// Whenever stripping or conversion occurs on a non-NULL legacy payload (including "" or
// whitespace-only strings per P2-1), the exact raw source string is preserved in legacy_payload_json.
func reconstructPublicTargetAndDisplay(
	id, sourceKind, rawTarget string,
	rawPayloadVal sql.NullString,
	skippedVersion *string,
) (json.RawMessage, json.RawMessage, sql.NullString) {
	target := reconstructPublicTarget(rawTarget)

	rawPayload := ""
	if rawPayloadVal.Valid {
		rawPayload = rawPayloadVal.String
	}

	var targetMap map[string]any
	_ = json.Unmarshal(target, &targetMap)

	// Try to parse rawPayload as a JSON object to inspect both valid and legacy fields.
	var payloadObj map[string]json.RawMessage
	trimmed := strings.TrimSpace(rawPayload)
	isValidObj := len(trimmed) > 0 && trimmed[0] == '{' && json.Unmarshal([]byte(trimmed), &payloadObj) == nil && payloadObj != nil

	// If rawPayload already passes ValidateInboxDisplay, reconstruct strictly from allowlisted
	// keys ONLY so any extra/private fields (e.g. "payload": "private-marker") are stripped (P1-2)!
	if isValidObj {
		if validKind, err := storage.ValidateInboxDisplay(json.RawMessage(trimmed)); err == nil {
			cleanDisplay, stripped := rebuildAllowlistedDisplay(validKind, payloadObj)
			var preserved sql.NullString
			if stripped && rawPayloadVal.Valid {
				preserved = sql.NullString{String: rawPayload, Valid: true}
			}
			return target, cleanDisplay, preserved
		}
	}

	// Legacy / default ('{}') / empty / whitespace / non-public payload -> synthesize valid
	// allowlisted public display AND preserve exact original non-NULL bytes (P1-2, P2-1)!
	var payloadMap map[string]any
	if isValidObj {
		_ = json.Unmarshal([]byte(trimmed), &payloadMap)
	}
	pickStr := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := payloadMap[k].(string); ok && v != "" {
				return v
			}
			if v, ok := targetMap[k].(string); ok && v != "" {
				return v
			}
		}
		return ""
	}

	var synthesized any
	switch sourceKind {
	case "system.pairing":
		reqID := pickStr("request_id")
		if reqID == "" {
			reqID = id
		}
		synthesized = map[string]any{
			"kind":       "system.pairing",
			"request_id": reqID,
		}
	case "session.question":
		iid := pickStr("interaction_id")
		if iid == "" {
			iid = id
		}
		synthesized = map[string]any{
			"kind":           "session.question",
			"interaction_id": iid,
		}
	case "session.approval":
		iid := pickStr("interaction_id")
		if iid == "" {
			iid = id
		}
		cat := pickStr("category")
		switch cat {
		case "command", "permission", "browser", "plan", "schedule":
		default:
			cat = "permission"
		}
		synthesized = map[string]any{
			"kind":           "session.approval",
			"interaction_id": iid,
			"category":       cat,
		}
	case "product.update":
		prod := pickStr("product")
		if prod != "gian" && prod != "integration" {
			prod = "gian"
		}
		targetID := pickStr("target_id")
		if targetID == "" {
			targetID = id
		}
		version := pickStr("version")
		if version == "" {
			version = "unknown"
		}
		channel := pickStr("channel")
		if channel == "" {
			channel = "stable"
		}
		phase := pickStr("phase")
		switch phase {
		case "available", "downloaded", "failed":
		default:
			phase = "available"
		}
		var skipped any
		if skippedVersion != nil {
			skipped = *skippedVersion
		}
		synthesized = map[string]any{
			"kind":            "product.update",
			"product":         prod,
			"target_id":       targetID,
			"version":         version,
			"channel":         channel,
			"phase":           phase,
			"skipped_version": skipped,
		}
	case "schedule.confirmation":
		cid := pickStr("confirmation_id")
		if cid == "" {
			cid = id
		}
		csid := pickStr("control_session_id", "session_id")
		if csid == "" {
			csid = id
		}
		synthesized = map[string]any{
			"kind":               "schedule.confirmation",
			"confirmation_id":    cid,
			"control_session_id": csid,
		}
	default: // system.repair
		scope := pickStr("scope", "repair")
		switch scope {
		case "account", "runtime", "schedule":
		default:
			scope = "runtime"
		}
		sub := pickStr("subject_id")
		if sub == "" {
			sub = id
		}
		synthesized = map[string]any{
			"kind":       "system.repair",
			"scope":      scope,
			"subject_id": sub,
		}
	}

	displayBytes, _ := json.Marshal(synthesized)
	var preserved sql.NullString
	if rawPayloadVal.Valid {
		// P2-1: Preserve EVERY non-NULL converted source string verbatim, including "" and whitespace!
		preserved = sql.NullString{String: rawPayload, Valid: true}
	}
	return target, json.RawMessage(displayBytes), preserved
}

// rebuildAllowlistedDisplay builds a fresh JSON object containing ONLY the exact allowlisted
// public fields for kind, reporting stripped=true if any unknown/extra keys were dropped (P1-2).
func rebuildAllowlistedDisplay(kind string, obj map[string]json.RawMessage) (json.RawMessage, bool) {
	pickRaw := func(k string) json.RawMessage { return obj[k] }
	stripped := false
	var out map[string]json.RawMessage

	switch kind {
	case "session.question":
		out = map[string]json.RawMessage{
			"kind":           pickRaw("kind"),
			"interaction_id": pickRaw("interaction_id"),
		}
		stripped = len(obj) != 2
	case "session.approval":
		out = map[string]json.RawMessage{
			"kind":           pickRaw("kind"),
			"interaction_id": pickRaw("interaction_id"),
			"category":       pickRaw("category"),
		}
		stripped = len(obj) != 3
	case "system.pairing":
		out = map[string]json.RawMessage{
			"kind":       pickRaw("kind"),
			"request_id": pickRaw("request_id"),
		}
		stripped = len(obj) != 2
	case "schedule.confirmation":
		out = map[string]json.RawMessage{
			"kind":               pickRaw("kind"),
			"confirmation_id":    pickRaw("confirmation_id"),
			"control_session_id": pickRaw("control_session_id"),
		}
		stripped = len(obj) != 3
	case "product.update":
		out = map[string]json.RawMessage{
			"kind":            pickRaw("kind"),
			"product":         pickRaw("product"),
			"target_id":       pickRaw("target_id"),
			"version":         pickRaw("version"),
			"channel":         pickRaw("channel"),
			"phase":           pickRaw("phase"),
			"skipped_version": pickRaw("skipped_version"),
		}
		stripped = len(obj) != 7
	case "system.repair":
		out = map[string]json.RawMessage{
			"kind":       pickRaw("kind"),
			"scope":      pickRaw("scope"),
			"subject_id": pickRaw("subject_id"),
		}
		expectedKeys := 3
		if entryRaw, hasEntry := obj["entry"]; hasEntry {
			var entryObj map[string]json.RawMessage
			if err := json.Unmarshal(entryRaw, &entryObj); err == nil && entryObj != nil {
				cleanEntry, _ := json.Marshal(map[string]json.RawMessage{
					"kind":     entryObj["kind"],
					"agent_id": entryObj["agent_id"],
				})
				out["entry"] = json.RawMessage(cleanEntry)
				expectedKeys = 4
				if len(entryObj) != 2 {
					stripped = true
				}
			}
		}
		if len(obj) != expectedKeys {
			stripped = true
		}
	}

	b, _ := json.Marshal(out)
	return json.RawMessage(b), stripped
}

// reconstructPublicTarget rebuilds target_json strictly from allowlisted InboxTarget fields,
// falling back to {"type":"unavailable","reason":"unknown"} when invalid.
func reconstructPublicTarget(rawTarget string) json.RawMessage {
	trimmed := strings.TrimSpace(rawTarget)
	if err := storage.ValidateInboxTarget(json.RawMessage(trimmed)); err != nil {
		return json.RawMessage(`{"type":"unavailable","reason":"unknown"}`)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil || obj == nil {
		return json.RawMessage(`{"type":"unavailable","reason":"unknown"}`)
	}
	var typ string
	_ = json.Unmarshal(obj["type"], &typ)
	var out map[string]json.RawMessage
	switch typ {
	case "session":
		out = map[string]json.RawMessage{
			"type":           obj["type"],
			"session_id":     obj["session_id"],
			"turn":           obj["turn"],
			"interaction_id": obj["interaction_id"],
		}
	case "system_repair":
		out = map[string]json.RawMessage{
			"type":       obj["type"],
			"repair":     obj["repair"],
			"subject_id": obj["subject_id"],
		}
	case "pairing":
		out = map[string]json.RawMessage{
			"type":       obj["type"],
			"request_id": obj["request_id"],
		}
	case "update":
		out = map[string]json.RawMessage{
			"type":      obj["type"],
			"product":   obj["product"],
			"target_id": obj["target_id"],
			"version":   obj["version"],
			"channel":   obj["channel"],
		}
	case "schedule_confirmation":
		out = map[string]json.RawMessage{
			"type":            obj["type"],
			"confirmation_id": obj["confirmation_id"],
		}
	case "unavailable":
		out = map[string]json.RawMessage{
			"type":   obj["type"],
			"reason": obj["reason"],
		}
	default:
		return json.RawMessage(`{"type":"unavailable","reason":"unknown"}`)
	}
	b, _ := json.Marshal(out)
	return json.RawMessage(b)
}
