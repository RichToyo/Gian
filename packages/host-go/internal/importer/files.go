package importer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

func isJSONTimestampKey(key string) bool {
	switch key {
	case "at", "createdAt", "created_at", "updatedAt", "updated_at",
		"deletedAt", "deleted_at", "scheduledFor", "scheduled_for",
		"missedFrom", "missed_from", "missedUntil", "missed_until":
		return true
	}
	if strings.HasSuffix(key, "_at") {
		return true
	}
	if len(key) >= 3 && strings.HasSuffix(key, "At") {
		prev := rune(key[len(key)-3])
		if unicode.IsLower(prev) {
			return true
		}
	}
	return false
}

func canonicalTimestampKeyName(key string) string {
	var b strings.Builder
	b.Grow(len(key) + 4)
	for i, r := range key {
		if unicode.IsUpper(r) {
			if i > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(unicode.ToLower(r))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func parseNormalizedTimestampInstant(tsStr string) (time.Time, error) {
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05",
	} {
		if t, err := time.Parse(layout, tsStr); err == nil {
			return t.UTC(), nil
		}
	}
	return time.Time{}, fmt.Errorf("unparseable timestamp %q", tsStr)
}

// validateJSONObjectTimestamps independently validates EVERY timestamp-named key present in rawObj
// (rejecting empty strings, numbers, booleans, invalid formats) and rejects conflicting alias values
// such as createdAt vs created_at or updatedAt vs updated_at (R2-13).
func validateJSONObjectTimestamps(rawObj map[string]json.RawMessage, ctxLabel string) error {
	keys := make([]string, 0, len(rawObj))
	for k := range rawObj {
		if isJSONTimestampKey(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)

	type parsedTS struct {
		key string
		ts  time.Time
		raw string
	}
	byCanon := make(map[string]parsedTS)
	for _, k := range keys {
		raw := rawObj[k]
		trimmed := trimRFC8259Whitespace(string(raw))
		if trimmed == "null" {
			continue
		}
		tsStr, err := parseStrictJSONTimestampField(&raw, "", ctxLabel+"."+k)
		if err != nil {
			return err
		}
		parsed, err := parseNormalizedTimestampInstant(tsStr)
		if err != nil {
			return fmt.Errorf("%w: invalid normalized timestamp in %s.%s (%q)", ErrInvalidLegacyData, ctxLabel, k, tsStr)
		}
		canon := canonicalTimestampKeyName(k)
		if prev, exists := byCanon[canon]; exists {
			if !prev.ts.Equal(parsed) {
				return fmt.Errorf("%w: conflicting timestamp aliases %s (%q) and %s (%q) in %s",
					ErrInvalidLegacyData, prev.key, prev.raw, k, tsStr, ctxLabel)
			}
		} else {
			byCanon[canon] = parsedTS{key: k, ts: parsed, raw: tsStr}
		}
	}
	return nil
}

type jsonTimestampAlias struct {
	name string
	raw  *json.RawMessage
}

// resolveStrictJSONTimestampAliases validates EVERY present non-null alias independently
// and rejects malformed or conflicting aliases before choosing a value (R2-13).
func resolveStrictJSONTimestampAliases(ctxLabel, fallback string, aliases ...jsonTimestampAlias) (string, error) {
	var chosenStr string
	var chosenTime time.Time
	var chosenName string
	hasChosen := false

	for _, a := range aliases {
		if a.raw == nil {
			continue
		}
		trimmed := trimRFC8259Whitespace(string(*a.raw))
		if trimmed == "null" {
			continue
		}
		tsStr, err := parseStrictJSONTimestampField(a.raw, "", ctxLabel+"."+a.name)
		if err != nil {
			return "", err
		}
		parsed, err := parseNormalizedTimestampInstant(tsStr)
		if err != nil {
			return "", fmt.Errorf("%w: invalid normalized timestamp in %s.%s (%q)", ErrInvalidLegacyData, ctxLabel, a.name, tsStr)
		}
		if !hasChosen {
			chosenStr = tsStr
			chosenTime = parsed
			chosenName = a.name
			hasChosen = true
		} else if !chosenTime.Equal(parsed) {
			return "", fmt.Errorf("%w: conflicting timestamp aliases %s (%q) and %s (%q) in %s",
				ErrInvalidLegacyData, chosenName, chosenStr, a.name, tsStr, ctxLabel)
		}
	}
	if !hasChosen {
		return fallback, nil
	}
	return chosenStr, nil
}

// importLegacySettingsJSON reads optional <LegacyDataDir>/settings.json strictly read-only
// and applies it with HIGHER precedence than SQL config defaults (matching TS storage/config.ts, P0-07, R2-04, R2-13),
// while refusing reserved import.legacy_meta.* keys (R14-06).
func importLegacySettingsJSON(ctx context.Context, tx *sql.Tx, dataDir string, expected *reconcileExpectations, report *ImportReport) error {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	settingsPath := filepath.Join(dataDir, "settings.json")
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("%w: unable to read legacy settings.json: %v", ErrInvalidLegacyData, err)
	}
	if !utf8.Valid(raw) {
		return fmt.Errorf("%w: legacy settings.json contains invalid UTF-8", ErrInvalidLegacyData)
	}

	// R17-05 & R17-07: Decode strictly from original bytes with RFC 8259 whitespace only and UseNumber()!
	rawTop, err := decodeStrictJSONRawMap(string(raw), "settings.json")
	if err != nil {
		return err
	}
	// R2-13: Independently validate every timestamp key & alias pair at top level BEFORE persisting.
	if err := validateJSONObjectTimestamps(rawTop, "settings.json"); err != nil {
		return err
	}

	parsed, err := decodeStrictJSONObject(string(raw), "settings.json")
	if err != nil {
		return err
	}

	// R15-08 & R16-07: Reject ANY reserved host/importer-owned internal key (import.*, search.*)
	// at BOTH top-level and nested settings object STRICTLY BEFORE skipping null/empty values!
	for topKey := range parsed {
		if isReservedInternalConfigKey(topKey) {
			return fmt.Errorf("%w: settings.json must not define reserved internal key %q", ErrInvalidLegacyData, topKey)
		}
	}

	kv := parsed
	if nestedRaw, hasSettings := parsed["settings"]; hasSettings {
		nested, ok := nestedRaw.(map[string]any)
		if !ok {
			return fmt.Errorf("%w: legacy settings.json 'settings' field must be an object", ErrInvalidLegacyData)
		}
		rawNested, nErr := decodeStrictJSONRawMap(string(rawTop["settings"]), "settings.json.settings")
		if nErr != nil {
			return nErr
		}
		if err := validateJSONObjectTimestamps(rawNested, "settings.json.settings"); err != nil {
			return err
		}
		kv = nested
	}

	for key, val := range kv {
		if isReservedInternalConfigKey(key) {
			return fmt.Errorf("%w: settings.json must not define reserved internal key %q", ErrInvalidLegacyData, key)
		}
		if key == "schemaVersion" || key == "schema_version" || val == nil {
			continue
		}
		var encoded string
		switch v := val.(type) {
		case string:
			encoded = v
		case bool:
			if v {
				encoded = "true"
			} else {
				encoded = "false"
			}
		case json.Number:
			encoded = v.String()
		case float64:
			b, _ := json.Marshal(v)
			encoded = string(b)
		default:
			b, err := json.Marshal(v)
			if err != nil {
				return fmt.Errorf("%w: encode setting %q: %v", ErrInvalidLegacyData, key, err)
			}
			encoded = string(b)
		}
		var prevVal string
		prevFound := false
		if expected != nil {
			if pv, ok, qErr := getMainConfigRaw(ctx, tx, key); qErr == nil && ok {
				prevVal = pv
				prevFound = true
			}
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO main.config (key, value, updated_at)
			VALUES (?, ?, datetime('now'))
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
			WHERE config.value <> excluded.value
		`, key, encoded)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			report.Counts.Settings++
		}
		expected.expectConfigOverwrite(key, encoded, prevFound, prevVal)
	}
	return nil
}

type legacyAgentRecord struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	PluginID    string           `json:"pluginId"`
	PluginIDSn  string           `json:"plugin_id"`
	Executor    string           `json:"executor"`
	Enabled     *bool            `json:"enabled"`
	CLIPath     *string          `json:"cliPath"`
	HomeMode    string           `json:"home_mode"`
	HomePath    string           `json:"home_path"`
	Home        map[string]any   `json:"home"`
	Runtime     any              `json:"runtime"`
	Defaults    any              `json:"defaults"`
	Config      any              `json:"config"`
	SortOrder   int              `json:"sortOrder"`
	SortOrdSn   int              `json:"sort_order"`
	CreatedAt   *json.RawMessage `json:"createdAt"`
	CreatedAtSn *json.RawMessage `json:"created_at"`
	UpdatedAt   *json.RawMessage `json:"updatedAt"`
	UpdatedAtSn *json.RawMessage `json:"updated_at"`
}

func parseStrictJSONTimestampField(raw *json.RawMessage, fallback, ctxLabel string) (string, error) {
	if raw == nil {
		return fallback, nil
	}
	trimmed := trimRFC8259Whitespace(string(*raw))
	if trimmed == "null" {
		return fallback, nil
	}
	var s string
	if err := json.Unmarshal(*raw, &s); err != nil {
		return "", fmt.Errorf("%w: invalid timestamp type in %s (%s)", ErrInvalidLegacyData, ctxLabel, trimmed)
	}
	ts, ok := parseTimestampString(s)
	if !ok {
		return "", fmt.Errorf("%w: invalid timestamp value in %s (%q)", ErrInvalidLegacyData, ctxLabel, s)
	}
	return ts, nil
}

// importLegacyAgentsJSON reads <LegacyDataDir>/agents.json (schema v6 matching packages/host/src/agents/manager.ts)
// strictly read-only, faithfully preserving home.kind:"custom", failing closed on any decoding/type/timestamp
// error, and registering complete canonical reconciliation including deterministic timestamps (P0-07, R2-04, R2-13).
func importLegacyAgentsJSON(ctx context.Context, tx *sql.Tx, dataDir string, knownAgents map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	agentsPath := filepath.Join(dataDir, "agents.json")
	raw, err := os.ReadFile(agentsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("%w: unable to read legacy agents.json: %v", ErrInvalidLegacyData, err)
	}

	if !utf8.Valid(raw) {
		return fmt.Errorf("%w: legacy agents.json contains invalid UTF-8", ErrInvalidLegacyData)
	}

	trimmed := trimRFC8259Whitespace(string(raw))
	if trimmed == "" {
		return fmt.Errorf("%w: legacy agents.json is empty", ErrInvalidLegacyData)
	}

	var rawRecords []json.RawMessage
	switch trimmed[0] {
	case '{':
		rawTop, err := decodeStrictJSONRawMap(string(raw), "agents.json")
		if err != nil {
			return err
		}
		if err := validateJSONObjectTimestamps(rawTop, "agents.json"); err != nil {
			return err
		}
		agentsRaw, ok := rawTop["agents"]
		if !ok || trimRFC8259Whitespace(string(agentsRaw)) == "null" {
			return fmt.Errorf("%w: legacy agents.json missing 'agents' array", ErrInvalidLegacyData)
		}
		if err := decodeStrictJSONValue(string(agentsRaw), "agents.json.agents", &rawRecords); err != nil {
			return err
		}
	case '[':
		if err := decodeStrictJSONValue(string(raw), "agents.json", &rawRecords); err != nil {
			return err
		}
	default:
		return fmt.Errorf("%w: unrecognized legacy agents.json root token", ErrInvalidLegacyData)
	}

	records := make([]legacyAgentRecord, len(rawRecords))
	rawMaps := make([]map[string]json.RawMessage, len(rawRecords))
	for i, rr := range rawRecords {
		rm, err := decodeStrictJSONRawMap(string(rr), fmt.Sprintf("agents.json[%d]", i))
		if err != nil {
			return err
		}
		rawMaps[i] = rm
		if err := decodeStrictJSONValue(string(rr), fmt.Sprintf("agents.json[%d]", i), &records[i]); err != nil {
			return err
		}
	}

	for idx, rec := range records {
		expected.recordSource("agents_json")
		// R2-13 & R14-04: Validate EVERY timestamp key & alias pair on each agent record BEFORE importing,
		// and preserve exact verbatim rec.ID (never TrimSpace, fail closed if empty!).
		labelID := rec.ID
		if labelID == "" {
			labelID = fmt.Sprintf("entry[%d]", idx)
		}
		if err := validateJSONObjectTimestamps(rawMaps[idx], "agents.json:"+labelID); err != nil {
			return err
		}
		id := rec.ID
		if id == "" {
			return fmt.Errorf("%w: legacy agents.json entry[%d] has empty id", ErrInvalidLegacyData, idx)
		}
		name := rec.Name
		if name == "" {
			name = id
		}
		pluginID := rec.PluginID
		if pluginID == "" {
			pluginID = rec.PluginIDSn
		}
		executor := rec.Executor
		if pluginID == "" {
			pluginID = executor
		}
		if executor == "" {
			executor = pluginID
		}
		if pluginID == "" {
			pluginID = "unknown"
			executor = "unknown"
		}
		enabled := 1
		if rec.Enabled != nil && !*rec.Enabled {
			enabled = 0
		}

		// P0-07: TS agents.json uses home.kind ("managed" | "custom" | "default" | "runtime-default")
		// in addition to home.mode; preserve "custom" accurately!
		homeMode := strings.TrimSpace(rec.HomeMode)
		homePath := rec.HomePath
		if rec.Home != nil {
			if k, ok := rec.Home["kind"].(string); ok && strings.TrimSpace(k) != "" {
				homeMode = strings.TrimSpace(k)
			} else if m, ok := rec.Home["mode"].(string); ok && strings.TrimSpace(m) != "" {
				homeMode = strings.TrimSpace(m)
			}
			if p, ok := rec.Home["path"].(string); ok && p != "" {
				homePath = p
			}
		}
		if homeMode == "" {
			homeMode = "managed"
		}
		var homePathNull sql.NullString
		if homePath != "" {
			homePathNull = sql.NullString{String: homePath, Valid: true}
		}

		// Preserve full runtime + cliPath + home object losslessly.
		var runtimeJSON, configJSON sql.NullString
		rtObj := map[string]any{}
		if rec.Runtime != nil {
			rtObj["runtime"] = rec.Runtime
		}
		if rec.CLIPath != nil && *rec.CLIPath != "" {
			rtObj["cliPath"] = *rec.CLIPath
		}
		if rec.Home != nil {
			rtObj["home"] = rec.Home
		}
		if len(rtObj) > 0 {
			if b, err := json.Marshal(rtObj); err == nil {
				runtimeJSON = sql.NullString{String: string(b), Valid: true}
			}
		}
		cfgObj := rec.Config
		if cfgObj == nil {
			cfgObj = rec.Defaults
		}
		if cfgObj != nil {
			if b, err := json.Marshal(cfgObj); err == nil {
				configJSON = sql.NullString{String: string(b), Valid: true}
			}
		}

		sortOrder := rec.SortOrder
		if sortOrder == 0 && rec.SortOrdSn != 0 {
			sortOrder = rec.SortOrdSn
		}
		// R2-13 & R2-04: Independently validate EVERY createdAt/created_at and updatedAt/updated_at
		// alias, reject malformed or conflicting values, and use deterministic epoch fallback when absent.
		createdAt, err := resolveStrictJSONTimestampAliases(
			"agents.json:"+id,
			deterministicEpochFallback,
			jsonTimestampAlias{name: "createdAt", raw: rec.CreatedAt},
			jsonTimestampAlias{name: "created_at", raw: rec.CreatedAtSn},
		)
		if err != nil {
			return err
		}
		updatedAt, err := resolveStrictJSONTimestampAliases(
			"agents.json:"+id,
			createdAt,
			jsonTimestampAlias{name: "updatedAt", raw: rec.UpdatedAt},
			jsonTimestampAlias{name: "updated_at", raw: rec.UpdatedAtSn},
		)
		if err != nil {
			return err
		}

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.agents (
				id, name, plugin_id, executor, enabled, home_mode, home_path,
				runtime_json, config_json, sort_order, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, pluginID, executor, enabled, homeMode, homePathNull,
			runtimeJSON, configJSON, sortOrder, createdAt, updatedAt)
		if err != nil {
			return err
		}
		knownAgents[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Agents++
		}
		expected.expectRowInsert("agents", []string{
			"id", "name", "plugin_id", "executor", "enabled", "home_mode", "home_path",
			"runtime_json", "config_json", "sort_order", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, name, pluginID, executor, enabled, homeMode, homePathNull,
			runtimeJSON, configJSON, sortOrder, createdAt, updatedAt,
		)
		expected.recordAccounted("agents_json")
	}
	return nil
}

// validateSafeSinglePathSegment ensures an identifier used as a single filesystem directory or file
// component (such as bot_id, connector_id, credential_version) is non-empty and cannot traverse or
// escape its parent directory while preserving exact verbatim bytes (including spaces, R14-03).
func validateSafeSinglePathSegment(label, val string) error {
	if val == "" {
		return fmt.Errorf("%w: empty %s", ErrInvalidLegacyData, label)
	}
	if strings.ContainsRune(val, 0) {
		return fmt.Errorf("%w: %s %q contains NUL byte", ErrSymlinkEscape, label, val)
	}
	if val == "." || val == ".." || strings.ContainsAny(val, `/\`) {
		return fmt.Errorf("%w: unsafe %s %q for filesystem path", ErrSymlinkEscape, label, val)
	}
	return nil
}

// lookupExactDirEntryRoot inspects relParent inside root via ReadDir so macOS case-insensitive
// filesystems NEVER silently match a differently-cased sibling (e.g. "B" when asked for "b", R15-02).
// Returns (info, exactExists, caseConflictName, err). When exactExists is false and a differently-cased
// entry aliases the same filesystem slot (os.SameFile), caseConflictName is that entry's exact name.
func lookupExactDirEntryRoot(root *os.Root, relParent, exactName string) (os.FileInfo, bool, string, error) {
	dirPath := relParent
	if dirPath == "" {
		dirPath = "."
	}
	df, err := root.Open(dirPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, "", nil
		}
		return nil, false, "", err
	}
	entries, rErr := df.ReadDir(-1)
	_ = df.Close()
	if rErr != nil {
		return nil, false, "", rErr
	}

	var foldedMatch string
	for _, de := range entries {
		name := de.Name()
		if name == exactName {
			fullRel := exactName
			if dirPath != "." {
				fullRel = filepath.Join(dirPath, exactName)
			}
			info, lErr := root.Lstat(fullRel)
			if lErr != nil {
				return nil, false, "", lErr
			}
			return info, true, "", nil
		}
		if foldedMatch == "" && canonicalCaseFoldSegment(name) == canonicalCaseFoldSegment(exactName) {
			foldedMatch = name
		}
	}

	exactRel := exactName
	if dirPath != "." {
		exactRel = filepath.Join(dirPath, exactName)
	}
	if infoExact, errE := root.Lstat(exactRel); errE == nil {
		// On a case-insensitive or Unicode-normalizing filesystem (e.g. macOS APFS), exactRel
		// resolved to an existing entry under a different spelling! Identify the colliding entry via os.SameFile.
		for _, entry := range entries {
			candRel := entry.Name()
			if dirPath != "." {
				candRel = filepath.Join(dirPath, candRel)
			}
			if infoCand, errC := root.Lstat(candRel); errC == nil && os.SameFile(infoExact, infoCand) {
				return nil, false, entry.Name(), nil
			}
		}
		if foldedMatch != "" {
			return nil, false, foldedMatch, nil
		}
		return nil, false, exactName, nil
	}
	return nil, false, "", nil
}

// minSimpleFoldRune maps a rune to the minimum rune in its Go stdlib unicode.SimpleFold
// equivalence cycle (e.g. 'S', 's', and 'ſ' U+017F all map to 'S'; 'K', 'k', 'K' U+212A map to 'K').
func minSimpleFoldRune(r rune) rune {
	minR := r
	for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
		if f < minR {
			minR = f
		}
	}
	return minR
}

// isFilesystemDefaultIgnorable returns true for Unicode default-ignorable codepoints that
// case-insensitive macOS APFS/HFS+ filesystems ignore during filename comparison (R18-03).
func isFilesystemDefaultIgnorable(r rune) bool {
	switch {
	case r == 0x00AD || r == 0x034F || r == 0x061C || r == 0x115F || r == 0x1160 || r == 0x17B4 || r == 0x17B5 || r == 0xFEFF:
		return true
	case r >= 0x180B && r <= 0x180F:
		return true
	case r >= 0x200B && r <= 0x200F:
		return true
	case r >= 0x202A && r <= 0x202E:
		return true
	case r >= 0x2060 && r <= 0x206F:
		return true
	case r >= 0xFE00 && r <= 0xFE0F:
		return true
	case r >= 0xE0100 && r <= 0xE01EF:
		return true
	default:
		return false
	}
}

// decomposePrecomposedLatinRune decomposes common precomposed Latin-1 / Latin Extended-A/B
// Unicode runes into their NFD base letter and combining diacritical marks (pure stdlib, R19-01).
func decomposePrecomposedLatinRune(r rune) (rune, []rune, bool) {
	switch r {
	case 0x00C0, 0x00E0:
		return 'A', []rune{0x0300}, true
	case 0x00C1, 0x00E1:
		return 'A', []rune{0x0301}, true
	case 0x00C2, 0x00E2:
		return 'A', []rune{0x0302}, true
	case 0x00C3, 0x00E3:
		return 'A', []rune{0x0303}, true
	case 0x00C4, 0x00E4:
		return 'A', []rune{0x0308}, true
	case 0x00C5, 0x00E5, 0x212B:
		return 'A', []rune{0x030A}, true
	case 0x00C7, 0x00E7:
		return 'C', []rune{0x0327}, true
	case 0x00C8, 0x00E8:
		return 'E', []rune{0x0300}, true
	case 0x00C9, 0x00E9:
		return 'E', []rune{0x0301}, true
	case 0x00CA, 0x00EA:
		return 'E', []rune{0x0302}, true
	case 0x00CB, 0x00EB:
		return 'E', []rune{0x0308}, true
	case 0x00CC, 0x00EC:
		return 'I', []rune{0x0300}, true
	case 0x00CD, 0x00ED:
		return 'I', []rune{0x0301}, true
	case 0x00CE, 0x00EE:
		return 'I', []rune{0x0302}, true
	case 0x00CF, 0x00EF:
		return 'I', []rune{0x0308}, true
	case 0x00D1, 0x00F1:
		return 'N', []rune{0x0303}, true
	case 0x00D2, 0x00F2:
		return 'O', []rune{0x0300}, true
	case 0x00D3, 0x00F3:
		return 'O', []rune{0x0301}, true
	case 0x00D4, 0x00F4:
		return 'O', []rune{0x0302}, true
	case 0x00D5, 0x00F5:
		return 'O', []rune{0x0303}, true
	case 0x00D6, 0x00F6:
		return 'O', []rune{0x0308}, true
	case 0x00D9, 0x00F9:
		return 'U', []rune{0x0300}, true
	case 0x00DA, 0x00FA:
		return 'U', []rune{0x0301}, true
	case 0x00DB, 0x00FB:
		return 'U', []rune{0x0302}, true
	case 0x00DC, 0x00FC:
		return 'U', []rune{0x0308}, true
	case 0x00DD, 0x00FD:
		return 'Y', []rune{0x0301}, true
	case 0x00FF, 0x0178:
		return 'Y', []rune{0x0308}, true
	case 0x0100, 0x0101:
		return 'A', []rune{0x0304}, true
	case 0x0102, 0x0103:
		return 'A', []rune{0x0306}, true
	case 0x0104, 0x0105:
		return 'A', []rune{0x0328}, true
	case 0x0106, 0x0107:
		return 'C', []rune{0x0301}, true
	case 0x0108, 0x0109:
		return 'C', []rune{0x0302}, true
	case 0x010A, 0x010B:
		return 'C', []rune{0x0307}, true
	case 0x010C, 0x010D:
		return 'C', []rune{0x030C}, true
	case 0x010E, 0x010F:
		return 'D', []rune{0x030C}, true
	case 0x0112, 0x0113:
		return 'E', []rune{0x0304}, true
	case 0x0114, 0x0115:
		return 'E', []rune{0x0306}, true
	case 0x0116, 0x0117:
		return 'E', []rune{0x0307}, true
	case 0x0118, 0x0119:
		return 'E', []rune{0x0328}, true
	case 0x011A, 0x011B:
		return 'E', []rune{0x030C}, true
	case 0x011C, 0x011D:
		return 'G', []rune{0x0302}, true
	case 0x011E, 0x011F:
		return 'G', []rune{0x0306}, true
	case 0x0120, 0x0121:
		return 'G', []rune{0x0307}, true
	case 0x0122, 0x0123:
		return 'G', []rune{0x0327}, true
	case 0x0124, 0x0125:
		return 'H', []rune{0x0302}, true
	case 0x0128, 0x0129:
		return 'I', []rune{0x0303}, true
	case 0x012A, 0x012B:
		return 'I', []rune{0x0304}, true
	case 0x012C, 0x012D:
		return 'I', []rune{0x0306}, true
	case 0x012E, 0x012F:
		return 'I', []rune{0x0328}, true
	case 0x0134, 0x0135:
		return 'J', []rune{0x0302}, true
	case 0x0136, 0x0137:
		return 'K', []rune{0x0327}, true
	case 0x0139, 0x013A:
		return 'L', []rune{0x0301}, true
	case 0x013B, 0x013C:
		return 'L', []rune{0x0327}, true
	case 0x013D, 0x013E:
		return 'L', []rune{0x030C}, true
	case 0x0143, 0x0144:
		return 'N', []rune{0x0301}, true
	case 0x0145, 0x0146:
		return 'N', []rune{0x0327}, true
	case 0x0147, 0x0148:
		return 'N', []rune{0x030C}, true
	case 0x014C, 0x014D:
		return 'O', []rune{0x0304}, true
	case 0x014E, 0x014F:
		return 'O', []rune{0x0306}, true
	case 0x0150, 0x0151:
		return 'O', []rune{0x030B}, true
	case 0x0154, 0x0155:
		return 'R', []rune{0x0301}, true
	case 0x0156, 0x0157:
		return 'R', []rune{0x0327}, true
	case 0x0158, 0x0159:
		return 'R', []rune{0x030C}, true
	case 0x015A, 0x015B:
		return 'S', []rune{0x0301}, true
	case 0x015C, 0x015D:
		return 'S', []rune{0x0302}, true
	case 0x015E, 0x015F:
		return 'S', []rune{0x0327}, true
	case 0x0160, 0x0161:
		return 'S', []rune{0x030C}, true
	case 0x0162, 0x0163:
		return 'T', []rune{0x0327}, true
	case 0x0164, 0x0165:
		return 'T', []rune{0x030C}, true
	case 0x0168, 0x0169:
		return 'U', []rune{0x0303}, true
	case 0x016A, 0x016B:
		return 'U', []rune{0x0304}, true
	case 0x016C, 0x016D:
		return 'U', []rune{0x0306}, true
	case 0x016E, 0x016F:
		return 'U', []rune{0x030A}, true
	case 0x0170, 0x0171:
		return 'U', []rune{0x030B}, true
	case 0x0172, 0x0173:
		return 'U', []rune{0x0328}, true
	case 0x0174, 0x0175:
		return 'W', []rune{0x0302}, true
	case 0x0176, 0x0177:
		return 'Y', []rune{0x0302}, true
	case 0x0179, 0x017A:
		return 'Z', []rune{0x0301}, true
	case 0x017B, 0x017C:
		return 'Z', []rune{0x0307}, true
	case 0x017D, 0x017E:
		return 'Z', []rune{0x030C}, true
	case 0x01CD, 0x01CE:
		return 'A', []rune{0x030C}, true
	case 0x01CF, 0x01D0:
		return 'I', []rune{0x030C}, true
	case 0x01D1, 0x01D2:
		return 'O', []rune{0x030C}, true
	case 0x01D3, 0x01D4:
		return 'U', []rune{0x030C}, true
	case 0x01F0:
		return 'J', []rune{0x030C}, true
	default:
		return 0, nil, false
	}
}

// canonicalCaseFoldSegment returns a conservative filesystem-equivalent canonical key for a single
// path segment using stdlib unicode.SimpleFold equivalence classes, Unicode full case-folding
// expansions (e.g. 'ß', 'ǰ', Armenian 'և', ligatures), precomposed Latin NFD decomposition,
// and default-ignorable codepoint stripping (zero external deps, R18-03, R19-01).
func canonicalCaseFoldSegment(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	writeFolded := func(rs ...rune) {
		for _, r := range rs {
			b.WriteRune(minSimpleFoldRune(r))
		}
	}
	for _, r := range s {
		if isFilesystemDefaultIgnorable(r) {
			continue
		}
		if base, marks, ok := decomposePrecomposedLatinRune(r); ok {
			b.WriteRune(minSimpleFoldRune(base))
			for _, m := range marks {
				b.WriteRune(m)
			}
			continue
		}
		switch r {
		case 'ß', 'ẞ':
			b.WriteString("SS")
		case 'İ':
			b.WriteRune('I')
		case 0x0149: // 'ŉ'
			writeFolded(0x02BC, 'N')
		case 0x0390: // Greek small letter iota with dialytika and tonos
			writeFolded(0x0399, 0x0308, 0x0301)
		case 0x03B0: // Greek small letter upsilon with dialytika and tonos
			writeFolded(0x03A5, 0x0308, 0x0301)
		case 0x0587: // Armenian small ligature ech yiwn ('և') -> 'եւ'
			writeFolded(0x0565, 0x0582)
		case 0x1E96: // 'ẖ'
			writeFolded('H', 0x0331)
		case 0x1E97: // 'ẗ'
			writeFolded('T', 0x0308)
		case 0x1E98: // 'ẘ'
			writeFolded('W', 0x030A)
		case 0x1E99: // 'ẙ'
			writeFolded('Y', 0x030A)
		case 0x1E9A: // 'ẚ'
			writeFolded('A', 0x02BE)
		case 'ﬀ':
			b.WriteString("FF")
		case 'ﬁ':
			b.WriteString("FI")
		case 'ﬂ':
			b.WriteString("FL")
		case 'ﬃ':
			b.WriteString("FFI")
		case 'ﬄ':
			b.WriteString("FFL")
		case 'ﬅ', 'ﬆ':
			b.WriteString("ST")
		case 0xFB13: // Armenian ligature men now
			writeFolded(0x0574, 0x0576)
		case 0xFB14: // Armenian ligature men ech
			writeFolded(0x0574, 0x0565)
		case 0xFB15: // Armenian ligature men ini
			writeFolded(0x0574, 0x056B)
		case 0xFB16: // Armenian ligature vew now
			writeFolded(0x057E, 0x0576)
		case 0xFB17: // Armenian ligature men xeh
			writeFolded(0x0574, 0x056D)
		default:
			b.WriteRune(minSimpleFoldRune(r))
		}
	}
	return b.String()
}

// canonicalCaseFoldPath applies canonicalCaseFoldSegment component-by-component to a slash path.
func canonicalCaseFoldPath(slashRel string) string {
	parts := strings.Split(slashRel, "/")
	for i, p := range parts {
		parts[i] = canonicalCaseFoldSegment(p)
	}
	return strings.Join(parts, "/")
}

// isCaseInsensitiveDir probes with ZERO filesystem writes whether dir (or its nearest existing
// ancestor) sits on a case-insensitive filesystem. Walks unconditionally to root without any hop
// cap, also inspects existing alphabetic sibling entries inside numeric-only directories, and
// defaults conservatively to true if case-sensitivity cannot be proven (R18-03).
func isCaseInsensitiveDir(dir string) bool {
	if dir == "" {
		return true
	}
	cur := filepath.Clean(dir)
	for {
		info, err := os.Stat(cur)
		if err == nil {
			base := filepath.Base(cur)
			parent := filepath.Dir(cur)
			if base != "" && base != "." && base != string(filepath.Separator) && parent != cur {
				toggled := toggleASCIICase(base)
				if toggled != base {
					i2, err2 := os.Stat(filepath.Join(parent, toggled))
					return err2 == nil && os.SameFile(info, i2)
				}
			}
			// If current directory name has no ASCII letters (e.g. numeric-only subdir), probe an
			// alphabetic entry inside cur if available before walking further up toward root!
			if info.IsDir() {
				if f, oErr := os.Open(cur); oErr == nil {
					entries, _ := f.ReadDir(64)
					_ = f.Close()
					for _, e := range entries {
						name := e.Name()
						toggled := toggleASCIICase(name)
						if toggled == name {
							continue
						}
						i1, e1 := os.Lstat(filepath.Join(cur, name))
						if e1 != nil {
							continue
						}
						i2, e2 := os.Lstat(filepath.Join(cur, toggled))
						return e2 == nil && os.SameFile(i1, i2)
					}
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			// Reached filesystem root without finding a definitive alphabetic probe:
			// default conservatively to case-insensitive collision checking!
			return true
		}
		cur = parent
	}
}

func toggleASCIICase(s string) string {
	b := []byte(s)
	changed := false
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - ('a' - 'A')
			changed = true
			break
		}
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
			changed = true
			break
		}
	}
	if !changed {
		return s
	}
	return string(b)
}

// validateDistinctBotMemoryDirsOnRoot ensures distinct bot IDs are safe path segments and never
// collide onto the same physical directory inode or differently-spelled entry on disk (R14-03, R15-02, R19-01).
// When rejectAnyUnmatchedConflict is true (destination root), ANY differently-spelled entry under
// bots/ that aliases botID is rejected; when false (source root), unrelated orphan directories not in
// botIDs are ignored while collisions between two imported botIDs are strictly rejected!
func validateDistinctBotMemoryDirsOnRoot(root *os.Root, botIDs []string, rejectAnyUnmatchedConflict bool) error {
	type seenDir struct {
		botID string
		info  os.FileInfo
	}
	botIDSet := make(map[string]bool, len(botIDs))
	for _, id := range botIDs {
		botIDSet[id] = true
	}
	var seen []seenDir
	seenExact := map[string]bool{}
	for _, botID := range botIDs {
		if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
			return err
		}
		if seenExact[botID] {
			continue
		}
		seenExact[botID] = true
		info, exactExists, caseConflict, err := lookupExactDirEntryRoot(root, "bots", botID)
		if err != nil {
			return err
		}
		if !exactExists {
			if caseConflict != "" && (rejectAnyUnmatchedConflict || botIDSet[caseConflict]) {
				return fmt.Errorf("%w: bot ID %q collides on disk with differently spelled entry %q under bots/", ErrFileConflict, botID, caseConflict)
			}
			continue
		}
		for _, prev := range seen {
			if os.SameFile(prev.info, info) {
				return fmt.Errorf("%w: distinct bot IDs %q and %q collide on memory directory on disk", ErrFileConflict, prev.botID, botID)
			}
		}
		seen = append(seen, seenDir{botID: botID, info: info})
	}
	return nil
}

// nearestExistingDir walks up from dir until an existing directory is found.
func nearestExistingDir(dir string) string {
	if strings.TrimSpace(dir) == "" {
		return ""
	}
	cur := filepath.Clean(dir)
	for {
		if info, err := os.Stat(cur); err == nil && info.IsDir() {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return ""
		}
		cur = parent
	}
}

// sameFilesystemDevice returns true if dirs a and b reside on the same OS filesystem device (st.Dev).
func sameFilesystemDevice(a, b string) bool {
	ia, errA := os.Stat(a)
	ib, errB := os.Stat(b)
	if errA != nil || errB != nil {
		return false
	}
	sa, okA := ia.Sys().(*syscall.Stat_t)
	sb, okB := ib.Sys().(*syscall.Stat_t)
	return okA && okB && sa.Dev == sb.Dev
}

// probeSiblingCollisionsOnFS performs a zero-side-effect kernel-exact collision check in an
// isolated 0700 scratch directory on os.TempDir() whenever os.TempDir() resides on the same
// filesystem device as targetDataDir (or legacyDataDir), proving whether ANY two distinct planned
// sibling names in the same logical parent directory resolve to the same physical directory entry
// or inode on the target filesystem (catching NFC/NFD, Unicode CaseFolding, APFS normalization,
// and case-insensitivity without writing anything inside targetDataDir or legacyDataDir, R19-01).
func probeSiblingCollisionsOnFS(targetDataDir, legacyDataDir string, siblingGroups map[string][]string) error {
	var multiGroups []string
	for parent, segs := range siblingGroups {
		if len(segs) >= 2 {
			multiGroups = append(multiGroups, parent)
		}
	}
	if len(multiGroups) == 0 {
		return nil
	}
	sort.Strings(multiGroups)

	probeAnchor := nearestExistingDir(targetDataDir)
	if probeAnchor == "" {
		probeAnchor = nearestExistingDir(legacyDataDir)
	}
	if probeAnchor == "" || !sameFilesystemDevice(probeAnchor, os.TempDir()) {
		return nil
	}

	probeDir, err := os.MkdirTemp("", "gian-imp-fsprobe-*")
	if err != nil {
		return fmt.Errorf("create filesystem collision probe dir: %w", err)
	}
	defer os.RemoveAll(probeDir)
	if err := os.Chmod(probeDir, 0o700); err != nil {
		return fmt.Errorf("chmod filesystem collision probe dir: %w", err)
	}
	probeRoot, err := os.OpenRoot(probeDir)
	if err != nil {
		return fmt.Errorf("open filesystem collision probe root: %w", err)
	}
	defer probeRoot.Close()

	type createdSeg struct {
		name string
		info os.FileInfo
	}
	for idx, parent := range multiGroups {
		segs := append([]string(nil), siblingGroups[parent]...)
		sort.Strings(segs)
		sub := fmt.Sprintf("g%d", idx)
		if err := probeRoot.Mkdir(sub, 0o700); err != nil {
			return fmt.Errorf("create collision probe group %q: %w", parent, err)
		}
		var seen []createdSeg
		for _, seg := range segs {
			rel := filepath.Join(sub, seg)
			f, oErr := probeRoot.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if oErr != nil {
				if errors.Is(oErr, os.ErrExist) {
					collidedWith := ""
					if infoDup, sErr := probeRoot.Lstat(rel); sErr == nil {
						for _, prev := range seen {
							if os.SameFile(prev.info, infoDup) {
								collidedWith = prev.name
								break
							}
						}
					}
					if collidedWith != "" {
						return fmt.Errorf("%w: distinct path segments %q and %q collide on target filesystem under %q", ErrFileConflict, collidedWith, seg, parent)
					}
					return fmt.Errorf("%w: path segment %q collides with a sibling on target filesystem under %q", ErrFileConflict, seg, parent)
				}
				return fmt.Errorf("%w: path segment %q under %q cannot be created on target filesystem: %v", ErrFileConflict, seg, parent, oErr)
			}
			_ = f.Close()
			info, lErr := probeRoot.Lstat(rel)
			if lErr != nil {
				return fmt.Errorf("stat probe entry %q under %q: %w", seg, parent, lErr)
			}
			for _, prev := range seen {
				if os.SameFile(prev.info, info) {
					return fmt.Errorf("%w: distinct path segments %q and %q resolve to the same physical file on target filesystem under %q", ErrFileConflict, prev.name, seg, parent)
				}
			}
			seen = append(seen, createdSeg{name: seg, info: info})
		}
	}
	return nil
}

// collectBasicPlanSiblingGroups builds sibling segment groups from plan bot IDs, connectors,
// and attachment paths for kernel-exact collision probing (R19-01).
func collectBasicPlanSiblingGroups(plan pendingCopyPlan, copyConns bool) map[string][]string {
	groups := map[string]map[string]bool{}
	addSeg := func(parent, seg string) {
		if seg == "" {
			return
		}
		if groups[parent] == nil {
			groups[parent] = map[string]bool{}
		}
		groups[parent][seg] = true
	}
	addPath := func(rel string) {
		slash := filepath.ToSlash(filepath.Clean(rel))
		if slash == "" || slash == "." {
			return
		}
		parts := strings.Split(slash, "/")
		parent := "."
		for _, part := range parts {
			if part == "" || part == "." {
				continue
			}
			addSeg(parent, part)
			if parent == "." {
				parent = part
			} else {
				parent = parent + "/" + part
			}
		}
	}
	for _, botID := range plan.BotIDs {
		addSeg("bots", botID)
	}
	for _, ref := range plan.ManagedConnectors {
		addSeg("bots", ref.BotID)
		addSeg("bots/"+ref.BotID+"/connectors", ref.ConnectorID)
		if copyConns {
			connParent := "bots/" + ref.BotID + "/connectors/" + ref.ConnectorID
			addSeg(connParent, ref.CredentialVersion)
			addSeg(connParent, "send")
			addSeg(connParent, "gian-tool-v1.sock")
		}
	}
	for _, ref := range plan.GroupAttachments {
		addPath(ref.DestRel)
	}
	out := make(map[string][]string, len(groups))
	for parent, set := range groups {
		list := make([]string, 0, len(set))
		for seg := range set {
			list = append(list, seg)
		}
		out[parent] = list
	}
	return out
}

// validateConnectorCredentialVersion validates that a connector credential_version is a safe
// single path segment and does not collide with generated helper scripts, sockets, or hidden temp files (R16-03, R16-04).
func validateConnectorCredentialVersion(credVer string) error {
	if err := validateSafeSinglePathSegment("credential_version", credVer); err != nil {
		return err
	}
	folded := canonicalCaseFoldSegment(credVer)
	if folded == canonicalCaseFoldSegment("send") || folded == canonicalCaseFoldSegment("gian-tool-v1.sock") {
		return fmt.Errorf("%w: connector credential_version %q collides with reserved helper filename", ErrFileConflict, credVer)
	}
	if strings.HasPrefix(credVer, ".") {
		return fmt.Errorf("%w: connector credential_version %q must not start with '.'", ErrInvalidLegacyData, credVer)
	}
	return nil
}

// checkDirWritableAndTraversable verifies that existing directory absDir is writable and searchable
// (W_OK|X_OK and owner rwx bits 0o300) so non-writable target directories fail in preflight (R16-04).
func checkDirWritableAndTraversable(absDir string) error {
	info, err := os.Stat(absDir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%w: expected directory at %q", ErrFileConflict, absDir)
	}
	if info.Mode().Perm()&0o300 != 0o300 {
		return fmt.Errorf("%w: destination directory %q is not writable/traversable (mode %#o)", ErrInvalidPermissions, absDir, info.Mode().Perm())
	}
	if err := syscall.Access(absDir, 0x2|0x1); err != nil {
		return fmt.Errorf("%w: destination directory %q is not writable/traversable: %v", ErrInvalidPermissions, absDir, err)
	}
	return nil
}

// checkDestPathNoConflictReadOnly inspects existing prefix components of relPath inside dstRoot
// strictly read-only, rejecting symlinks, non-writable parents, loose private dir perms, and
// case-insensitive collisions BEFORE DB commit (R15-02, R15-05, R16-04).
func checkDestPathNoConflictReadOnly(dstRoot *os.Root, absTargetDir, relPath string, isDir bool, enforcePrivate bool) error {
	if err := rejectRawDotDotOrTrailingSep(relPath, isDir); err != nil {
		return err
	}
	cleaned := filepath.Clean(relPath)
	if cleaned == "." || cleaned == "" {
		return nil
	}
	parts := strings.Split(cleaned, string(filepath.Separator))
	cur := ""
	for i, part := range parts {
		if part == "" || part == "." {
			continue
		}
		parent := "."
		if cur != "" {
			parent = cur
		}
		info, exactExists, caseConflict, err := lookupExactDirEntryRoot(dstRoot, parent, part)
		if err != nil {
			return err
		}
		if !exactExists {
			if caseConflict != "" {
				return fmt.Errorf("%w: destination component %q under %q collides with pre-existing %q on case-insensitive filesystem", ErrFileConflict, part, parent, caseConflict)
			}
			// Remaining descendant components do not exist yet; verify the deepest existing ancestor is writable/traversable!
			ancestorAbs := absTargetDir
			if parent != "." {
				ancestorAbs = filepath.Join(absTargetDir, parent)
			}
			if err := checkDirWritableAndTraversable(ancestorAbs); err != nil {
				return err
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: destination component %q is a symlink", ErrSymlinkEscape, filepath.Join(parent, part))
		}
		isLast := i == len(parts)-1
		if (!isLast || isDir) && !info.IsDir() {
			return fmt.Errorf("%w: expected directory at destination %q", ErrFileConflict, filepath.Join(parent, part))
		}
		if (!isLast || isDir) && enforcePrivate && info.Mode().Perm() != 0o700 {
			return fmt.Errorf("%w: directory %q has mode %#o (expected 0700)", ErrInvalidPermissions, filepath.Join(parent, part), info.Mode().Perm())
		}
		if isLast && !isDir && !info.Mode().IsRegular() {
			return fmt.Errorf("%w: destination %q is not a regular file", ErrFileConflict, filepath.Join(parent, part))
		}
		if cur == "" {
			cur = part
		} else {
			cur = filepath.Join(cur, part)
		}
	}
	return nil
}

// checkDestFileNoConflictReadOnly performs full read-only destination preflight for a file that will be
// copied/written to relPath in dstRoot: rejects intermediate/leaf symlinks, case-folding collisions,
// non-writable parent directories, wrong exact permissions, and differing pre-existing file content (R16-04).
func checkDestFileNoConflictReadOnly(
	dstRoot *os.Root,
	absTargetDir, relPath string,
	wantBytes []byte,
	exactMode os.FileMode,
	enforceExactMode bool,
	enforcePrivateParent bool,
) error {
	if err := checkDestPathNoConflictReadOnly(dstRoot, absTargetDir, relPath, false, enforcePrivateParent); err != nil {
		return err
	}
	cleaned := filepath.Clean(relPath)
	parent := filepath.Dir(cleaned)
	base := filepath.Base(cleaned)
	info, exactExists, caseConflict, err := lookupExactDirEntryRoot(dstRoot, parent, base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !exactExists {
		if caseConflict != "" {
			return fmt.Errorf("%w: destination file %q under %q collides with pre-existing %q", ErrFileConflict, base, parent, caseConflict)
		}
		// File does not exist yet; if parent directory exists, verify it is writable/traversable for atomic temp file creation!
		parentAbs := absTargetDir
		if parent != "." {
			parentAbs = filepath.Join(absTargetDir, parent)
		}
		if _, statErr := os.Stat(parentAbs); statErr == nil {
			if err := checkDirWritableAndTraversable(parentAbs); err != nil {
				return err
			}
		}
		return nil
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: destination %q is a symlink", ErrSymlinkEscape, cleaned)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: destination %q is not a regular file", ErrFileConflict, cleaned)
	}
	if enforceExactMode && info.Mode().Perm() != exactMode {
		return fmt.Errorf("%w: destination %q has mode %#o (expected %#o)", ErrInvalidPermissions, cleaned, info.Mode().Perm(), exactMode)
	}
	f, err := dstRoot.Open(cleaned)
	if err != nil {
		return err
	}
	got, rErr := io.ReadAll(f)
	_ = f.Close()
	if rErr != nil {
		return rErr
	}
	if !bytes.Equal(got, wantBytes) {
		return fmt.Errorf("%w: %s differs from expected content", ErrFileConflict, cleaned)
	}
	return nil
}

// validateFilesystemPreflight validates ALL deterministic filesystem constraints BEFORE opening
// or committing the target DB transaction (R15-02, R15-05, R16-03, R16-04): safe path segments for
// every bot, connector, credential version, and attachment; reserved helper filename collisions;
// source subtree/file checks; destination symlinks, differing content, permissions, non-writable
// parents, and case-folding & physical-identity collisions!
func validateFilesystemPreflight(legacyDataDir, targetDataDir string, plan pendingCopyPlan, copyMemory, copyConns bool) error {
	for _, botID := range plan.BotIDs {
		if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
			return err
		}
	}
	for _, ref := range plan.ManagedConnectors {
		if err := validateSafeSinglePathSegment("bot_id", ref.BotID); err != nil {
			return err
		}
		if err := validateSafeSinglePathSegment("connector_id", ref.ConnectorID); err != nil {
			return err
		}
		if err := validateConnectorCredentialVersion(ref.CredentialVersion); err != nil {
			return err
		}
	}
	for _, ref := range plan.GroupAttachments {
		if err := validateSafeSinglePathSegment("attachment_id", ref.AttachmentID); err != nil {
			return err
		}
		if err := rejectRawDotDotOrTrailingSep(ref.SourceRel, false); err != nil {
			return err
		}
		if err := rejectRawDotDotOrTrailingSep(ref.DestRel, false); err != nil {
			return err
		}
	}

	// Validate all required source files (symlinks, non-regulars, exact spelling, missing credentials/attachments).
	if err := validateRequiredSourceFiles(legacyDataDir, plan, copyMemory, copyConns); err != nil {
		return err
	}

	var srcRoot *os.Root
	if strings.TrimSpace(legacyDataDir) != "" {
		absLegacyDir, lErr := canonicalizeMaybeNonExistentPath(legacyDataDir)
		if lErr != nil {
			return fmt.Errorf("preflight resolve legacy data dir: %w", lErr)
		}
		sr, rErr := os.OpenRoot(absLegacyDir)
		if rErr != nil {
			return fmt.Errorf("preflight open legacy data dir root: %w", rErr)
		}
		srcRoot = sr
		defer srcRoot.Close()
	}

	// R17-04: Build ONE UNIFIED destination path inventory across ALL copy categories AND ALL
	// generated outputs (bot memory files/dirs, managed connector dirs/credentials/send helpers,
	// and group attachments) BEFORE opening any DB transaction or target dir! Reject BOTH exact
	// cross-category collisions (e.g. attachment targeting connector "send") AND file-vs-directory
	// ancestor/descendant collisions (e.g. "send" vs "send/sub" in either order) AND case-folding
	// collisions on case-insensitive filesystems!
	probeDir := targetDataDir
	if probeDir == "" {
		probeDir = legacyDataDir
	}
	caseInsensitive := probeDir == "" || isCaseInsensitiveDir(probeDir)
	normKey := func(slashRel string) string {
		if caseInsensitive {
			return canonicalCaseFoldPath(slashRel)
		}
		return slashRel
	}
	type plannedDest struct {
		rel   string
		label string
	}
	plannedFiles := map[string]plannedDest{}
	plannedDirs := map[string]plannedDest{}
	siblingSets := map[string]map[string]bool{}
	addSiblingSeg := func(parent, seg string) {
		if seg == "" {
			return
		}
		if siblingSets[parent] == nil {
			siblingSets[parent] = map[string]bool{}
		}
		siblingSets[parent][seg] = true
	}
	registerPlanned := func(relPath string, isDir bool, label string) error {
		slash := filepath.ToSlash(filepath.Clean(relPath))
		if slash == "" || slash == "." {
			return nil
		}
		parts := strings.Split(slash, "/")
		// Record every parent->child segment for kernel-exact sibling collision probing (R19-01).
		segParent := "."
		for _, part := range parts {
			if part == "" || part == "." {
				continue
			}
			addSiblingSeg(segParent, part)
			if segParent == "." {
				segParent = part
			} else {
				segParent = segParent + "/" + part
			}
		}
		// Register and check all ancestor directories for file-vs-dir and case-folding collisions!
		anc := ""
		limit := len(parts) - 1
		if isDir {
			limit = len(parts)
		}
		for i := 0; i < limit; i++ {
			if anc == "" {
				anc = parts[i]
			} else {
				anc = anc + "/" + parts[i]
			}
			ak := normKey(anc)
			if prevFile, exists := plannedFiles[ak]; exists {
				return fmt.Errorf("%w: destination directory %q (%s) collides with planned file %q (%s)", ErrFileConflict, anc, label, prevFile.rel, prevFile.label)
			}
			if prevDir, exists := plannedDirs[ak]; exists {
				if caseInsensitive && prevDir.rel != anc {
					return fmt.Errorf("%w: destination directory %q (%s) case-folds onto %q (%s)", ErrFileConflict, anc, label, prevDir.rel, prevDir.label)
				}
			} else {
				plannedDirs[ak] = plannedDest{rel: anc, label: label}
			}
		}
		if !isDir {
			fk := normKey(slash)
			if prevDir, exists := plannedDirs[fk]; exists {
				return fmt.Errorf("%w: destination file %q (%s) collides with planned directory %q (%s)", ErrFileConflict, slash, label, prevDir.rel, prevDir.label)
			}
			if prevFile, exists := plannedFiles[fk]; exists {
				return fmt.Errorf("%w: destination file %q (%s) collides with planned file %q (%s)", ErrFileConflict, slash, label, prevFile.rel, prevFile.label)
			}
			plannedFiles[fk] = plannedDest{rel: slash, label: label}
		}
		return nil
	}

	// R19-01: Check ALL bot IDs unconditionally for Unicode/case-folding AND OS-level filesystem
	// collisions (even when only one bot has memory files!), so two distinct bot IDs (e.g. NFC
	// vs NFD or Unicode full case folds) can NEVER share a physical directory under bots/!
	if len(plan.BotIDs) > 0 {
		seenFoldedBots := map[string]string{}
		for _, botID := range plan.BotIDs {
			addSiblingSeg("bots", botID)
			if caseInsensitive {
				folded := canonicalCaseFoldSegment(botID)
				if prev, ok := seenFoldedBots[folded]; ok && prev != botID {
					return fmt.Errorf("%w: distinct bot IDs %q and %q collide on case-insensitive filesystem", ErrFileConflict, prev, botID)
				}
				seenFoldedBots[folded] = botID
			}
		}
	}
	if copyMemory {
		if srcRoot != nil {
			for _, botID := range plan.BotIDs {
				relMemDir := filepath.Join("bots", botID, "memory")
				if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
					if errors.Is(err, os.ErrNotExist) {
						continue
					}
					return fmt.Errorf("bot %q memory source preflight: %w", botID, err)
				}
				if err := registerPlanned(relMemDir, true, "bot "+botID+" memory dir"); err != nil {
					return err
				}
				if err := walkSubtreeRoot(srcRoot, relMemDir, func(childRel string, info os.FileInfo) error {
					return registerPlanned(childRel, info.IsDir(), "bot "+botID+" memory")
				}); err != nil {
					return err
				}
			}
		}
	}
	if copyConns {
		for _, ref := range plan.ManagedConnectors {
			relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
			if err := registerPlanned(relConnDir, true, "connector "+ref.ConnectorID+" dir"); err != nil {
				return err
			}
			if err := registerPlanned(filepath.Join(relConnDir, ref.CredentialVersion), false, "connector "+ref.ConnectorID+" credential"); err != nil {
				return err
			}
			if err := registerPlanned(filepath.Join(relConnDir, "send"), false, "connector "+ref.ConnectorID+" send helper"); err != nil {
				return err
			}
			addSiblingSeg(filepath.ToSlash(relConnDir), "gian-tool-v1.sock")
		}
	}
	seenAttExact := map[string]bool{}
	for _, ref := range plan.GroupAttachments {
		pairKey := ref.SourceRel + "\x00" + ref.DestRel
		if seenAttExact[pairKey] {
			continue
		}
		seenAttExact[pairKey] = true
		if err := registerPlanned(ref.DestRel, false, "group attachment "+ref.AttachmentID); err != nil {
			return err
		}
	}

	// R19-01: Run kernel-exact OS sibling collision probe on the target filesystem device BEFORE
	// opening any DB transaction or modifying targetDataDir (catches NFC/NFD, Armenian 'և' vs 'եւ',
	// 'ǰ' vs 'j\u030c', and any APFS/HFS+/case-insensitive normalization equivalence in BOTH DryRun and Import!).
	siblingGroups := make(map[string][]string, len(siblingSets))
	for parent, set := range siblingSets {
		list := make([]string, 0, len(set))
		for seg := range set {
			list = append(list, seg)
		}
		siblingGroups[parent] = list
	}
	if err := probeSiblingCollisionsOnFS(targetDataDir, legacyDataDir, siblingGroups); err != nil {
		return err
	}

	needsAnyDestWrite := (copyMemory && len(plan.BotIDs) > 0) ||
		(copyConns && len(plan.ManagedConnectors) > 0) ||
		len(plan.GroupAttachments) > 0
	if !needsAnyDestWrite || strings.TrimSpace(targetDataDir) == "" {
		return nil
	}
	// In-place auto-upgrade (LegacyDataDir == TargetDataDir): validate source files and
	// verify in-place connector credential (0600) and send script executability/compatibility (P1-07).
	if isSameDataDir(legacyDataDir, targetDataDir) {
		if copyConns && len(plan.ManagedConnectors) > 0 && srcRoot != nil {
			for _, ref := range plan.ManagedConnectors {
				if err := validateInPlaceConnectorFiles(srcRoot, ref, false); err != nil {
					return err
				}
			}
		}
		return nil
	}

	absTargetDir, err := canonicalizeMaybeNonExistentPath(targetDataDir)
	if err != nil {
		return fmt.Errorf("preflight resolve target data dir: %w", err)
	}
	dstRoot, err := os.OpenRoot(absTargetDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// Target data dir does not exist yet: walk up to deepest existing ancestor and verify it is writable/traversable!
			cur := filepath.Dir(absTargetDir)
			for {
				if _, sErr := os.Stat(cur); sErr == nil {
					return checkDirWritableAndTraversable(cur)
				} else if !os.IsNotExist(sErr) {
					return fmt.Errorf("preflight inspect target ancestor %q: %w", cur, sErr)
				}
				parent := filepath.Dir(cur)
				if parent == cur {
					return nil
				}
				cur = parent
			}
		}
		return fmt.Errorf("preflight open target data dir root: %w", err)
	}
	defer dstRoot.Close()

	// R19-01: Check ALL bot IDs against pre-existing destination entries under bots/ (catching
	// case-insensitive or Unicode-equivalent pre-existing target dirs even when a bot has no memory files).
	if len(plan.BotIDs) > 0 {
		if err := validateDistinctBotMemoryDirsOnRoot(dstRoot, plan.BotIDs, true); err != nil {
			return err
		}
	}

	readSrcBytes := func(rel string) ([]byte, error) {
		if srcRoot == nil {
			return nil, fmt.Errorf("%w: legacy data dir is required to read %q", ErrInvalidOptions, rel)
		}
		sf, oErr := srcRoot.Open(rel)
		if oErr != nil {
			return nil, oErr
		}
		b, rErr := io.ReadAll(sf)
		_ = sf.Close()
		return b, rErr
	}

	if copyMemory && srcRoot != nil {
		for _, botID := range plan.BotIDs {
			relMemDir := filepath.Join("bots", botID, "memory")
			if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return fmt.Errorf("bot %q memory source preflight: %w", botID, err)
			}
			if err := checkDestPathNoConflictReadOnly(dstRoot, absTargetDir, relMemDir, true, false); err != nil {
				return fmt.Errorf("bot %q memory destination preflight: %w", botID, err)
			}
			if err := walkSubtreeRoot(srcRoot, relMemDir, func(childRel string, info os.FileInfo) error {
				if info.IsDir() {
					return checkDestPathNoConflictReadOnly(dstRoot, absTargetDir, childRel, true, false)
				}
				srcBytes, rErr := readSrcBytes(childRel)
				if rErr != nil {
					return rErr
				}
				return checkDestFileNoConflictReadOnly(dstRoot, absTargetDir, childRel, srcBytes, 0o600, false, false)
			}); err != nil {
				return fmt.Errorf("bot %q memory destination preflight: %w", botID, err)
			}
		}
	}
	if copyConns {
		for _, ref := range plan.ManagedConnectors {
			relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
			relCredFile := filepath.Join(relConnDir, ref.CredentialVersion)
			relSendFile := filepath.Join(relConnDir, "send")
			if err := checkDestPathNoConflictReadOnly(dstRoot, absTargetDir, relConnDir, true, true); err != nil {
				return fmt.Errorf("connector %q destination preflight: %w", ref.ConnectorID, err)
			}
			credBytes, rErr := readSrcBytes(relCredFile)
			if rErr != nil {
				return fmt.Errorf("connector %q read credential preflight: %w", ref.ConnectorID, rErr)
			}
			if err := checkDestFileNoConflictReadOnly(dstRoot, absTargetDir, relCredFile, credBytes, 0o600, true, true); err != nil {
				return fmt.Errorf("connector %q credential preflight: %w", ref.ConnectorID, err)
			}
			sendBytes := []byte(buildConnectorSendScript(absTargetDir, ref.BotID, ref.ConnectorID))
			if err := checkDestFileNoConflictReadOnly(dstRoot, absTargetDir, relSendFile, sendBytes, 0o700, true, true); err != nil {
				return fmt.Errorf("connector %q send preflight: %w", ref.ConnectorID, err)
			}
		}
	}
	for _, ref := range plan.GroupAttachments {
		attBytes, rErr := readSrcBytes(ref.SourceRel)
		if rErr != nil {
			return fmt.Errorf("group attachment %q read source preflight: %w", ref.SourceRel, rErr)
		}
		if err := checkDestFileNoConflictReadOnly(dstRoot, absTargetDir, ref.DestRel, attBytes, 0o600, false, false); err != nil {
			return fmt.Errorf("group attachment %q destination preflight: %w", ref.DestRel, err)
		}
	}
	return nil
}

// rejectRawDotDotOrTrailingSep rejects any raw ".." or "." path segment BEFORE filepath.Clean
// can lexically collapse "symlink/.." or "file/.", and optionally rejects trailing separators (R11-02, R12-01).
func rejectRawDotDotOrTrailingSep(rel string, allowTrailingSep bool) error {
	if strings.ContainsRune(rel, 0) {
		return fmt.Errorf("%w: path %q contains NUL byte", ErrSymlinkEscape, rel)
	}
	if !allowTrailingSep && (strings.HasSuffix(rel, "/") || strings.HasSuffix(rel, string(filepath.Separator))) {
		return fmt.Errorf("%w: file path %q must not end with separator", ErrSymlinkEscape, rel)
	}
	for _, part := range strings.FieldsFunc(rel, func(r rune) bool {
		return r == '/' || r == filepath.Separator
	}) {
		if part == ".." {
			return fmt.Errorf("%w: path %q contains forbidden '..' traversal", ErrSymlinkEscape, rel)
		}
		if part == "." && !(allowTrailingSep && rel == ".") {
			return fmt.Errorf("%w: path %q contains forbidden '.' segment", ErrSymlinkEscape, rel)
		}
	}
	return nil
}

// ensureNoSymlinkDirRoot walks relDir component-by-component inside root via root.Lstat,
// refusing any symlink component (R2-02) and optionally creating missing directories with perm.
// When enforcePrivate is true, any pre-existing directory with group/other permission bits fails (R2-03).
func ensureNoSymlinkDirRoot(root *os.Root, relDir string, create bool, perm os.FileMode, enforcePrivate bool) error {
	if err := rejectRawDotDotOrTrailingSep(relDir, true); err != nil {
		return err
	}
	cleaned := filepath.Clean(relDir)
	if cleaned == "." || cleaned == "" {
		return nil
	}
	if filepath.IsAbs(cleaned) || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return fmt.Errorf("%w: invalid relative directory %q", ErrSymlinkEscape, relDir)
	}
	parts := strings.Split(cleaned, string(filepath.Separator))
	cur := ""
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return fmt.Errorf("%w: invalid parent traversal in %q", ErrSymlinkEscape, relDir)
		}
		parent := "."
		if cur != "" {
			parent = cur
		}
		if cur == "" {
			cur = part
		} else {
			cur = filepath.Join(cur, part)
		}
		// R15-02: Require EXACT case-sensitive directory entry match via ReadDir!
		// On macOS case-insensitive APFS, a differently-cased sibling (e.g. "B" when asked for "b")
		// MUST NEVER be silently matched on source (returns ErrNotExist) or silently written into
		// on destination (fails closed with ErrFileConflict)!
		info, exactExists, caseConflict, err := lookupExactDirEntryRoot(root, parent, part)
		if err != nil {
			return err
		}
		if exactExists {
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: symlink component %q", ErrSymlinkEscape, cur)
			}
			if !info.IsDir() {
				return fmt.Errorf("%w: expected directory at %q", ErrFileConflict, cur)
			}
			if enforcePrivate && info.Mode().Perm() != 0o700 {
				return fmt.Errorf("%w: directory %q has mode %#o (expected 0700)", ErrInvalidPermissions, cur, info.Mode().Perm())
			}
			continue
		}
		if !create {
			return os.ErrNotExist
		}
		if caseConflict != "" {
			return fmt.Errorf("%w: destination directory component %q under %q collides with pre-existing %q", ErrFileConflict, part, parent, caseConflict)
		}
		if err := root.Mkdir(cur, perm); err != nil {
			// Re-check exact entry in case of benign race, still enforcing non-symlink & exact case checks.
			info2, exact2, conflict2, statErr := lookupExactDirEntryRoot(root, parent, part)
			if statErr != nil {
				return err
			}
			if !exact2 {
				if conflict2 != "" {
					return fmt.Errorf("%w: destination directory component %q under %q collides with pre-existing %q", ErrFileConflict, part, parent, conflict2)
				}
				return err
			}
			if info2.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: symlink component %q", ErrSymlinkEscape, cur)
			}
			if !info2.IsDir() {
				return fmt.Errorf("%w: expected directory at %q", ErrFileConflict, cur)
			}
		} else if enforcePrivate {
			if cErr := root.Chmod(cur, perm); cErr != nil {
				return cErr
			}
		}
	}
	return nil
}

// writeBytesSafeRoot writes data into dstRoot at relFile with atomic temp-file rename,
// enforcing symlink-free ancestor prefixes, conflict detection, and exact permission checks (R2-02, R2-03).
func writeBytesSafeRoot(dstRoot *os.Root, relFile string, data []byte, mode os.FileMode, enforceExactMode bool, enforcePrivateParent bool) (bool, error) {
	if err := rejectRawDotDotOrTrailingSep(relFile, false); err != nil {
		return false, err
	}
	cleaned := filepath.Clean(relFile)
	if cleaned == "." || cleaned == "" || filepath.IsAbs(cleaned) || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return false, fmt.Errorf("%w: invalid destination path %q", ErrSymlinkEscape, relFile)
	}
	parent := filepath.Dir(cleaned)
	if err := ensureNoSymlinkDirRoot(dstRoot, parent, true, 0o700, enforcePrivateParent); err != nil {
		return false, err
	}

	base := filepath.Base(cleaned)
	dstInfo, exactExists, caseConflict, statErr := lookupExactDirEntryRoot(dstRoot, parent, base)
	if statErr != nil {
		return false, statErr
	}
	if !exactExists && caseConflict != "" {
		return false, fmt.Errorf("%w: destination file %q under %q collides with pre-existing %q", ErrFileConflict, base, parent, caseConflict)
	}
	if exactExists {
		if dstInfo.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("%w: destination %q is a symlink", ErrSymlinkEscape, cleaned)
		}
		if !dstInfo.Mode().IsRegular() {
			return false, fmt.Errorf("%w: destination %q is not a regular file", ErrFileConflict, cleaned)
		}
		if enforceExactMode && dstInfo.Mode().Perm() != mode {
			return false, fmt.Errorf("%w: destination %q has mode %#o (expected %#o)", ErrInvalidPermissions, cleaned, dstInfo.Mode().Perm(), mode)
		}
		df, err := dstRoot.Open(cleaned)
		if err != nil {
			return false, err
		}
		dstBytes, rErr := io.ReadAll(df)
		_ = df.Close()
		if rErr != nil {
			return false, rErr
		}
		if bytes.Equal(dstBytes, data) {
			return false, nil
		}
		return false, fmt.Errorf("%w: %s differs from expected content", ErrFileConflict, cleaned)
	}

	tmpRel := fmt.Sprintf(".%s.gian-imp-%s.tmp", filepath.Base(cleaned), uuid.NewString())
	if parent != "." {
		tmpRel = filepath.Join(parent, tmpRel)
	}
	tf, err := dstRoot.OpenFile(tmpRel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return false, err
	}
	published := false
	defer func() {
		if !published {
			_ = dstRoot.Remove(tmpRel)
		}
	}()
	if _, err := tf.Write(data); err != nil {
		_ = tf.Close()
		return false, err
	}
	if err := tf.Chmod(mode); err != nil {
		_ = tf.Close()
		return false, err
	}
	if err := tf.Sync(); err != nil {
		_ = tf.Close()
		return false, err
	}
	if err := tf.Close(); err != nil {
		return false, err
	}
	if err := dstRoot.Rename(tmpRel, cleaned); err != nil {
		return false, err
	}
	published = true
	return true, nil
}

// copyFileSafeRoot copies relSrc from srcRoot to relDst in dstRoot with atomic temp write,
// refusing symlinks and non-regular files in both roots and checking exact permissions/conflicts (P1-09, R2-02, R2-03).
func copyFileSafeRoot(srcRoot, dstRoot *os.Root, relSrc, relDst string, mode os.FileMode, enforceExactMode bool, enforcePrivateParent bool) (copied bool, err error) {
	if err := rejectRawDotDotOrTrailingSep(relSrc, false); err != nil {
		return false, err
	}
	if err := rejectRawDotDotOrTrailingSep(relDst, false); err != nil {
		return false, err
	}
	cleanedSrc := filepath.Clean(relSrc)
	parentSrc := filepath.Dir(cleanedSrc)
	if parentSrc != "." {
		if err := ensureNoSymlinkDirRoot(srcRoot, parentSrc, false, 0, false); err != nil {
			return false, err
		}
	}
	srcInfo, exactSrc, _, err := lookupExactDirEntryRoot(srcRoot, parentSrc, filepath.Base(cleanedSrc))
	if err != nil {
		return false, err
	}
	if !exactSrc {
		return false, os.ErrNotExist
	}
	if srcInfo.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("%w: source %q is a symlink", ErrSymlinkEscape, cleanedSrc)
	}
	if !srcInfo.Mode().IsRegular() {
		return false, fmt.Errorf("%w: source %q is not a regular file", ErrInvalidLegacyData, cleanedSrc)
	}
	sf, err := srcRoot.Open(cleanedSrc)
	if err != nil {
		return false, err
	}
	srcBytes, readErr := io.ReadAll(sf)
	_ = sf.Close()
	if readErr != nil {
		return false, readErr
	}
	return writeBytesSafeRoot(dstRoot, relDst, srcBytes, mode, enforceExactMode, enforcePrivateParent)
}

func openDataDirRoots(legacyDataDir, targetDataDir string) (*os.Root, *os.Root, error) {
	srcRoot, err := os.OpenRoot(legacyDataDir)
	if err != nil {
		return nil, nil, fmt.Errorf("open legacy data dir root: %w", err)
	}
	if err := os.MkdirAll(targetDataDir, 0o700); err != nil {
		_ = srcRoot.Close()
		return nil, nil, fmt.Errorf("ensure target data dir: %w", err)
	}
	dstRoot, err := os.OpenRoot(targetDataDir)
	if err != nil {
		_ = srcRoot.Close()
		return nil, nil, fmt.Errorf("open target data dir root: %w", err)
	}
	return srcRoot, dstRoot, nil
}

// walkSubtreeRoot walks relDir exclusively via os.Root descriptor calls (zero path-based escape, R2-02).
func walkSubtreeRoot(root *os.Root, relDir string, fn func(relPath string, info os.FileInfo) error) error {
	f, err := root.Open(relDir)
	if err != nil {
		return err
	}
	entries, readErr := f.ReadDir(-1)
	_ = f.Close()
	if readErr != nil {
		return readErr
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, entry := range entries {
		childRel := filepath.Join(relDir, entry.Name())
		info, err := root.Lstat(childRel)
		if err != nil {
			return err
		}
		if err := fn(childRel, info); err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink == 0 && info.IsDir() {
			if err := walkSubtreeRoot(root, childRel, fn); err != nil {
				return err
			}
		}
	}
	return nil
}

func isSameDataDir(legacyDataDir, targetDataDir string) bool {
	if strings.TrimSpace(legacyDataDir) == "" || strings.TrimSpace(targetDataDir) == "" {
		return false
	}
	canonA, errA := canonicalizeMaybeNonExistentPath(legacyDataDir)
	canonB, errB := canonicalizeMaybeNonExistentPath(targetDataDir)
	if errA == nil && errB == nil && canonA == canonB {
		return true
	}
	infoA, sErrA := os.Stat(legacyDataDir)
	infoB, sErrB := os.Stat(targetDataDir)
	if sErrA == nil && sErrB == nil && os.SameFile(infoA, infoB) {
		return true
	}
	return false
}

// copyBotMemoryDirs non-destructively copies <legacyDataDir>/bots/<botId>/memory/ into
// <targetDataDir>/bots/<botId>/memory/ anchored at top-level data dir os.OpenRoot handles (R2-02, R2-03).
func copyBotMemoryDirs(legacyDataDir, targetDataDir string, botIDs []string, report *ImportReport) error {
	if len(botIDs) == 0 {
		return nil
	}
	if strings.TrimSpace(legacyDataDir) == "" {
		return fmt.Errorf("%w: legacy data dir is required to copy bot memory", ErrInvalidOptions)
	}
	if strings.TrimSpace(targetDataDir) == "" {
		return fmt.Errorf("%w: target data dir is required to copy bot memory", ErrInvalidOptions)
	}
	if isSameDataDir(legacyDataDir, targetDataDir) {
		// In-place upgrade: bot memory files are already in targetDataDir; verify symlink-free
		// source without self-copying or truncating existing files.
		srcRoot, err := os.OpenRoot(legacyDataDir)
		if err != nil {
			return fmt.Errorf("open legacy data dir root: %w", err)
		}
		defer srcRoot.Close()
		for _, botID := range botIDs {
			if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
				return err
			}
			relMemDir := filepath.Join("bots", botID, "memory")
			if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return fmt.Errorf("bot %s memory inspect: %w", botID, err)
			}
		}
		return nil
	}
	srcRoot, dstRoot, err := openDataDirRoots(legacyDataDir, targetDataDir)
	if err != nil {
		return err
	}
	defer srcRoot.Close()
	defer dstRoot.Close()

	if err := validateDistinctBotMemoryDirsOnRoot(srcRoot, botIDs, false); err != nil {
		return err
	}
	if err := validateDistinctBotMemoryDirsOnRoot(dstRoot, botIDs, true); err != nil {
		return err
	}
	for _, botID := range botIDs {
		if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
			return err
		}
		relMemDir := filepath.Join("bots", botID, "memory")
		if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			// R2-02: Fail closed on symlinks or invalid entries in required source memory subtrees!
			return fmt.Errorf("bot %s memory inspect: %w", botID, err)
		}

		// Validate destination prefix strictly inside dstRoot BEFORE creating any descendant (R2-02)!
		if err := ensureNoSymlinkDirRoot(dstRoot, relMemDir, true, 0o700, false); err != nil {
			return fmt.Errorf("bot %s memory destination: %w", botID, err)
		}

		err := walkSubtreeRoot(srcRoot, relMemDir, func(childRel string, info os.FileInfo) error {
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: bot %s memory source %q is a symlink", ErrSymlinkEscape, botID, childRel)
			}
			if info.IsDir() {
				return ensureNoSymlinkDirRoot(dstRoot, childRel, true, 0o700, false)
			}
			if !info.Mode().IsRegular() {
				return fmt.Errorf("%w: bot %s memory source %q is not a regular file", ErrInvalidLegacyData, botID, childRel)
			}
			copied, err := copyFileSafeRoot(srcRoot, dstRoot, childRel, childRel, 0o600, false, false)
			if err != nil {
				return err
			}
			if copied {
				report.Counts.BotMemoryFiles++
			}
			return nil
		})
		if err != nil {
			return fmt.Errorf("copy bot %s memory: %w", botID, err)
		}
	}
	// R19-01: Re-verify destination bot directory distinctness after copy so no two distinct bot IDs
	// can ever share a physical directory inode on disk!
	if err := validateDistinctBotMemoryDirsOnRoot(dstRoot, botIDs, true); err != nil {
		return err
	}
	return nil
}

// managedConnectorRef identifies an active managed connector whose 0600 credential file
// and destination-targeted send script must be migrated when CopyConnectorCredentials is enabled (R2-03).
type managedConnectorRef struct {
	BotID             string `json:"bot_id"`
	ConnectorID       string `json:"connector_id"`
	CredentialVersion string `json:"credential_version"`
}

// pendingAttachmentRef records the exact source and destination relative paths for a group attachment (R2-05).
type pendingAttachmentRef struct {
	AttachmentID string `json:"attachment_id"`
	SourceRel    string `json:"source_rel"`
	DestRel      string `json:"dest_rel"`
}

// pendingCopyPlan is persisted atomically inside the DB transaction so retries execute
// the exact pending filesystem plan without reconstructing unmanaged connectors as managed (R2-03, R2-05).
type pendingCopyPlan struct {
	Version           int                    `json:"version"`
	SnapshotSHA256    string                 `json:"snapshot_sha256"`
	BotIDs            []string               `json:"bot_ids"`
	ManagedConnectors []managedConnectorRef  `json:"managed_connectors"`
	GroupAttachments  []pendingAttachmentRef `json:"group_attachments"`
}

func resolveAttachmentRelativePath(absLegacyDir, rawPath string) (string, error) {
	// R12-01: Preserve raw attachment path bytes verbatim (NEVER strings.TrimSpace!) so a literal
	// filename such as "a.txt " is never silently rewritten into sibling "a.txt".
	if rawPath == "" {
		return "", fmt.Errorf("%w: empty attachment storage_path", ErrInvalidLegacyData)
	}
	if strings.ContainsRune(rawPath, 0) {
		return "", fmt.Errorf("%w: group attachment storage_path %q contains NUL byte", ErrInvalidLegacyData, rawPath)
	}
	// R11-02: Reject trailing separator immediately; an attachment must be a file, never a dir.
	if strings.HasSuffix(rawPath, "/") || strings.HasSuffix(rawPath, string(filepath.Separator)) {
		return "", fmt.Errorf("%w: group attachment storage_path %q must not end with separator", ErrSymlinkEscape, rawPath)
	}

	splitRaw := func(s string) []string {
		return strings.FieldsFunc(s, func(r rune) bool {
			return r == '/' || r == filepath.Separator
		})
	}

	validateRemainder := func(segs []string) (string, error) {
		var kept []string
		for _, seg := range segs {
			if seg == "" {
				continue
			}
			// R12-01: NEVER allow "." segments (including terminal "a.txt/." or "a.txt/./b"),
			// matching POSIX ENOTDIR semantics for file paths!
			if seg == "." {
				return "", fmt.Errorf("%w: group attachment storage_path %q contains '.' segment", ErrSymlinkEscape, rawPath)
			}
			// R11-02: NEVER allow ".." below legacyDataDir (prevents lexical collapse of "link/..")!
			if seg == ".." {
				return "", fmt.Errorf("%w: group attachment storage_path %q contains '..' traversal", ErrSymlinkEscape, rawPath)
			}
			kept = append(kept, seg)
		}
		if len(kept) == 0 {
			return "", fmt.Errorf("%w: invalid group attachment relative path %q", ErrSymlinkEscape, rawPath)
		}
		// Join raw verified segments without calling filepath.Clean on any "."/".." components.
		out := strings.Join(kept, string(filepath.Separator))
		if filepath.IsAbs(out) {
			return "", fmt.Errorf("%w: invalid group attachment relative path %q", ErrSymlinkEscape, rawPath)
		}
		return out, nil
	}

	if !filepath.IsAbs(rawPath) {
		return validateRemainder(splitRaw(rawPath))
	}

	// R2-02 & R2-05 & R11-02 & R12-01: Distinguish OS-level trusted root aliases (e.g. macOS
	// /tmp -> /private/tmp, /var -> /private/var) from descendant symlinks or "."/".." traversal
	// INSIDE legacyDataDir! Preserve raw bytes verbatim and NEVER call filepath.Clean BEFORE
	// matching canonBase and validating raw remainder segments!
	canonBase, err := canonicalDBPath(absLegacyDir)
	if err != nil {
		return "", fmt.Errorf("%w: resolve legacy data dir %q: %v", ErrInvalidOptions, absLegacyDir, err)
	}

	vol := filepath.VolumeName(rawPath)
	rest := rawPath[len(vol):]
	rawParts := splitRaw(rest)
	prefix := vol + string(filepath.Separator)
	for i := 0; i < len(rawParts)-1; i++ {
		seg := rawParts[i]
		if seg == "" {
			continue
		}
		if strings.HasSuffix(prefix, string(filepath.Separator)) {
			prefix = prefix + seg
		} else {
			prefix = prefix + string(filepath.Separator) + seg
		}
		// Resolve the raw prefix faithfully via POSIX CanonicalizePath (handles /tmp -> /private/tmp
		// and rejects non-directory traversal like base/file/..). Stop at the FIRST prefix matching
		// canonBase so EVERY descendant segment below canonBase stays UNRESOLVED and verbatim!
		evalP, evalErr := canonicalDBPath(prefix)
		if evalErr == nil && evalP == canonBase {
			return validateRemainder(rawParts[i+1:])
		}
	}

	// P1-2: Relocated backup rebase — production 0.7.9 stores absolute paths such as
	// "/Users/<user>/.gian/attachments/channels/<ch>/<file>.png". When importing from a
	// relocated backup directory (--legacy-dir), safely rebase the "attachments/..." suffix
	// onto absLegacyDir ONLY IF the entire path has zero "." or ".." traversal segments.
	// Downstream os.Root.Lstat validation strictly rejects any symlink escape inside legacyDir.
	for _, seg := range rawParts {
		if seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: group attachment storage_path %q contains traversal segment", ErrSymlinkEscape, rawPath)
		}
	}
	for i := 0; i < len(rawParts)-1; i++ {
		if rawParts[i] == "attachments" || rawParts[i] == "pa-attachments" {
			return validateRemainder(rawParts[i:])
		}
	}

	return "", fmt.Errorf("%w: group attachment storage_path %q escapes legacy data dir", ErrSymlinkEscape, rawPath)
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// buildConnectorSendScript matches packages/host/src/pa/connector-files.ts:20-35 verbatim,
// targeting the DESTINATION 0.8.0 data directory and tool socket path (never legacy absolute paths, R2-03).
func buildConnectorSendScript(absTargetDataDir, botID, connectorID string) string {
	sockPath := filepath.Join(absTargetDataDir, "run", "gian-tool-v1.sock")
	connDir := filepath.Join(absTargetDataDir, "bots", botID, "connectors", connectorID)
	curl := `/usr/bin/curl -q --noproxy "*" --silent --show-error --fail --max-time 30 --unix-socket ` + shellSingleQuote(sockPath)
	return strings.Join([]string{
		"#!/bin/sh",
		"set -eu",
		"version=$(" + curl + " http://localhost/integrations/pa/versions/" + connectorID + ")",
		`case "$version" in ""|*[!0-9a-f-]*) exit 1;; esac`,
		"exec " + curl + " --header @" + shellSingleQuote(connDir+string(filepath.Separator)) + `"$version"` +
			" --header 'Content-Type: application/json' --data-binary @- http://localhost/integrations/pa/events",
		"",
	}, "\n")
}

// validateInPlaceConnectorFiles validates an active managed connector's existing files during
// an in-place upgrade (LegacyDataDir == TargetDataDir): credential file must be 0600 regular
// non-symlink, and any existing (or required post-import) `send` script must be a non-symlink
// owner-executable (not group/world writable) shell script (P1-07).
func validateInPlaceConnectorFiles(root *os.Root, ref managedConnectorRef, requireSend bool) error {
	relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
	credInfo, exactCred, _, err := lookupExactDirEntryRoot(root, relConnDir, ref.CredentialVersion)
	if err != nil {
		return fmt.Errorf("connector %s stat credential: %w", ref.ConnectorID, err)
	}
	if !exactCred {
		return fmt.Errorf("%w: connector %s credential %s missing", ErrMissingConnectorCredential, ref.ConnectorID, ref.CredentialVersion)
	}
	if credInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: connector %s credential %s is a symlink", ErrSymlinkEscape, ref.ConnectorID, ref.CredentialVersion)
	}
	if !credInfo.Mode().IsRegular() {
		return fmt.Errorf("%w: connector %s credential %s is not a regular file", ErrInvalidLegacyData, ref.ConnectorID, ref.CredentialVersion)
	}
	if credInfo.Mode().Perm() != 0o600 {
		return fmt.Errorf("%w: in-place connector %s credential %s has mode %#o (expected 0600)", ErrInvalidPermissions, ref.ConnectorID, ref.CredentialVersion, credInfo.Mode().Perm())
	}

	sendInfo, exactSend, _, sErr := lookupExactDirEntryRoot(root, relConnDir, "send")
	if sErr != nil {
		return fmt.Errorf("connector %s stat send helper: %w", ref.ConnectorID, sErr)
	}
	if !exactSend {
		if requireSend {
			return fmt.Errorf("%w: in-place connector %s send helper missing", ErrFileConflict, ref.ConnectorID)
		}
		return nil
	}
	if sendInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: connector %s send helper is a symlink", ErrSymlinkEscape, ref.ConnectorID)
	}
	if !sendInfo.Mode().IsRegular() {
		return fmt.Errorf("%w: connector %s send helper is not a regular file", ErrFileConflict, ref.ConnectorID)
	}
	perm := sendInfo.Mode().Perm()
	if perm&0o100 == 0 || perm&0o022 != 0 {
		return fmt.Errorf("%w: in-place connector %s send helper has unsafe or non-executable mode %#o", ErrInvalidPermissions, ref.ConnectorID, perm)
	}
	sf, oErr := root.Open(filepath.Join(relConnDir, "send"))
	if oErr != nil {
		return fmt.Errorf("connector %s open send helper: %w", ref.ConnectorID, oErr)
	}
	var hdr [64]byte
	n, rErr := sf.Read(hdr[:])
	_ = sf.Close()
	if rErr != nil && !errors.Is(rErr, io.EOF) {
		return fmt.Errorf("connector %s read send helper: %w", ref.ConnectorID, rErr)
	}
	head := string(hdr[:n])
	if !strings.HasPrefix(head, "#!/bin/sh") && !strings.HasPrefix(head, "#!/usr/bin/env ") {
		return fmt.Errorf("%w: in-place connector %s send helper lacks valid shell shebang", ErrFileConflict, ref.ConnectorID)
	}
	return nil
}

func copyManagedConnectorFiles(legacyDataDir, targetDataDir string, refs []managedConnectorRef, report *ImportReport) error {
	if len(refs) == 0 {
		return nil
	}
	if strings.TrimSpace(legacyDataDir) == "" {
		return fmt.Errorf("%w: legacy data dir is required to copy connector credentials", ErrInvalidOptions)
	}
	if strings.TrimSpace(targetDataDir) == "" {
		return fmt.Errorf("%w: target data dir is required to copy connector credentials", ErrInvalidOptions)
	}
	absTargetDir, err := canonicalizeMaybeNonExistentPath(targetDataDir)
	if err != nil {
		return fmt.Errorf("resolve target data dir: %w", err)
	}
	inPlace := isSameDataDir(legacyDataDir, absTargetDir)
	srcRoot, dstRoot, err := openDataDirRoots(legacyDataDir, absTargetDir)
	if err != nil {
		return err
	}
	defer srcRoot.Close()
	defer dstRoot.Close()

	for _, ref := range refs {
		if err := validateSafeSinglePathSegment("bot_id", ref.BotID); err != nil {
			return err
		}
		if err := validateSafeSinglePathSegment("connector_id", ref.ConnectorID); err != nil {
			return err
		}
		if err := validateConnectorCredentialVersion(ref.CredentialVersion); err != nil {
			return err
		}
		relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
		relCredFile := filepath.Join(relConnDir, ref.CredentialVersion)
		relSendFile := filepath.Join(relConnDir, "send")

		// R2-03: Active connector credential MUST exist as a regular non-symlink file in srcRoot!
		if err := ensureNoSymlinkDirRoot(srcRoot, relConnDir, false, 0, false); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("%w: connector %s (%s) directory missing", ErrMissingConnectorCredential, ref.ConnectorID, relConnDir)
			}
			return fmt.Errorf("connector %s source dir: %w", ref.ConnectorID, err)
		}
		credInfo, exactCred, _, err := lookupExactDirEntryRoot(srcRoot, relConnDir, ref.CredentialVersion)
		if err != nil {
			return fmt.Errorf("connector %s stat credential: %w", ref.ConnectorID, err)
		}
		if !exactCred {
			return fmt.Errorf("%w: connector %s credential %s missing", ErrMissingConnectorCredential, ref.ConnectorID, ref.CredentialVersion)
		}
		if credInfo.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: connector %s credential %s is a symlink", ErrSymlinkEscape, ref.ConnectorID, ref.CredentialVersion)
		}
		if !credInfo.Mode().IsRegular() {
			return fmt.Errorf("%w: connector %s credential %s is not a regular file", ErrInvalidLegacyData, ref.ConnectorID, ref.CredentialVersion)
		}

		if inPlace {
			// P1-07: In-place upgrade verifies 0600 credential perms and any existing send script's
			// executability/shebang compatibility without overwriting live files; generates missing send.
			if err := validateInPlaceConnectorFiles(srcRoot, ref, false); err != nil {
				return err
			}
			_, exactSend, _, sErr := lookupExactDirEntryRoot(dstRoot, relConnDir, "send")
			if sErr != nil {
				return fmt.Errorf("connector %s stat send helper: %w", ref.ConnectorID, sErr)
			}
			if exactSend {
				continue
			}
			sendScript := buildConnectorSendScript(absTargetDir, ref.BotID, ref.ConnectorID)
			copiedSend, sendErr := writeBytesSafeRoot(dstRoot, relSendFile, []byte(sendScript), 0o700, false, false)
			if sendErr != nil {
				return fmt.Errorf("write connector %s send helper: %w", ref.ConnectorID, sendErr)
			}
			if copiedSend {
				report.Counts.ConnectorCredentialFile++
			}
			continue
		}

		// R2-02 & R2-03: Validate/create destination connector dir strictly inside dstRoot with exact 0700 perms!
		if err := ensureNoSymlinkDirRoot(dstRoot, relConnDir, true, 0o700, true); err != nil {
			return fmt.Errorf("connector %s destination dir: %w", ref.ConnectorID, err)
		}

		// Copy active credential version strictly with exact 0600 (rejecting pre-existing wrong perms & conflicts!).
		copied, copyErr := copyFileSafeRoot(srcRoot, dstRoot, relCredFile, relCredFile, 0o600, true, true)
		if copyErr != nil {
			return fmt.Errorf("copy connector %s credential: %w", ref.ConnectorID, copyErr)
		}
		if copied {
			report.Counts.ConnectorCredentialFile++
		}

		// R2-03: Regenerate `send` targeting DESTINATION data dir & socket (never copying legacy absolute paths!)
		// with exact 0700 permissions and propagate EVERY error!
		sendScript := buildConnectorSendScript(absTargetDir, ref.BotID, ref.ConnectorID)
		copiedSend, sendErr := writeBytesSafeRoot(dstRoot, relSendFile, []byte(sendScript), 0o700, true, true)
		if sendErr != nil {
			return fmt.Errorf("write connector %s send helper: %w", ref.ConnectorID, sendErr)
		}
		if copiedSend {
			report.Counts.ConnectorCredentialFile++
		}
	}
	return nil
}

// copyGroupAttachmentFiles copies persisted pa_group_attachments files safely from legacyDataDir
// to targetDataDir anchored at top-level os.OpenRoot handles (R2-02, R2-03, R2-05).
func copyGroupAttachmentFiles(legacyDataDir, targetDataDir string, refs []pendingAttachmentRef, report *ImportReport) error {
	if len(refs) == 0 {
		return nil
	}
	if strings.TrimSpace(legacyDataDir) == "" {
		return fmt.Errorf("%w: legacy data dir is required to copy group attachments", ErrInvalidOptions)
	}
	if strings.TrimSpace(targetDataDir) == "" {
		return fmt.Errorf("%w: target data dir is required to copy group attachments", ErrInvalidOptions)
	}
	absLegacyDir, err := canonicalizeMaybeNonExistentPath(legacyDataDir)
	if err != nil {
		return err
	}
	if isSameDataDir(absLegacyDir, targetDataDir) {
		return nil
	}
	srcRoot, dstRoot, err := openDataDirRoots(absLegacyDir, targetDataDir)
	if err != nil {
		return err
	}
	defer srcRoot.Close()
	defer dstRoot.Close()

	seen := map[string]bool{}
	for _, ref := range refs {
		key := ref.SourceRel + "\x00" + ref.DestRel
		if seen[key] {
			continue
		}
		seen[key] = true
		copied, err := copyFileSafeRoot(srcRoot, dstRoot, ref.SourceRel, ref.DestRel, 0o600, false, false)
		if err != nil {
			return fmt.Errorf("copy group attachment %q: %w", ref.SourceRel, err)
		}
		if copied {
			report.Counts.IMAttachmentFiles++
		}
	}
	return nil
}

// validateRequiredSourceFiles performs strictly read-only source validation for DryRun so
// missing/non-regular connector credentials or source memory/attachment symlinks fail closed (R2-02, R2-03, R2-05).
func validateRequiredSourceFiles(legacyDataDir string, plan pendingCopyPlan, copyMemory, copyConns bool) error {
	if strings.TrimSpace(legacyDataDir) == "" {
		return nil
	}
	srcRoot, err := os.OpenRoot(legacyDataDir)
	if err != nil {
		return fmt.Errorf("open legacy data dir root: %w", err)
	}
	defer srcRoot.Close()

	if copyMemory {
		if err := validateDistinctBotMemoryDirsOnRoot(srcRoot, plan.BotIDs, false); err != nil {
			return err
		}
		for _, botID := range plan.BotIDs {
			if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
				return err
			}
			relMemDir := filepath.Join("bots", botID, "memory")
			if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return fmt.Errorf("bot %s memory inspect: %w", botID, err)
			}
			if err := walkSubtreeRoot(srcRoot, relMemDir, func(childRel string, info os.FileInfo) error {
				if info.Mode()&os.ModeSymlink != 0 {
					return fmt.Errorf("%w: bot %s memory source %q is a symlink", ErrSymlinkEscape, botID, childRel)
				}
				if !info.IsDir() && !info.Mode().IsRegular() {
					return fmt.Errorf("%w: bot %s memory source %q is not a regular file", ErrInvalidLegacyData, botID, childRel)
				}
				return nil
			}); err != nil {
				return err
			}
		}
	}
	if copyConns {
		for _, ref := range plan.ManagedConnectors {
			if err := validateSafeSinglePathSegment("bot_id", ref.BotID); err != nil {
				return err
			}
			if err := validateSafeSinglePathSegment("connector_id", ref.ConnectorID); err != nil {
				return err
			}
			if err := validateConnectorCredentialVersion(ref.CredentialVersion); err != nil {
				return err
			}
			relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
			if err := ensureNoSymlinkDirRoot(srcRoot, relConnDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return fmt.Errorf("%w: connector %s (%s) directory missing", ErrMissingConnectorCredential, ref.ConnectorID, relConnDir)
				}
				return fmt.Errorf("connector %s source dir: %w", ref.ConnectorID, err)
			}
			credInfo, exactCred, _, err := lookupExactDirEntryRoot(srcRoot, relConnDir, ref.CredentialVersion)
			if err != nil {
				return fmt.Errorf("connector %s stat credential: %w", ref.ConnectorID, err)
			}
			if !exactCred {
				return fmt.Errorf("%w: connector %s credential %s missing", ErrMissingConnectorCredential, ref.ConnectorID, ref.CredentialVersion)
			}
			if credInfo.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: connector %s credential %s is a symlink", ErrSymlinkEscape, ref.ConnectorID, ref.CredentialVersion)
			}
			if !credInfo.Mode().IsRegular() {
				return fmt.Errorf("%w: connector %s credential %s is not a regular file", ErrInvalidLegacyData, ref.ConnectorID, ref.CredentialVersion)
			}
		}
	}
	for _, ref := range plan.GroupAttachments {
		if err := rejectRawDotDotOrTrailingSep(ref.SourceRel, false); err != nil {
			return fmt.Errorf("group attachment %q: %w", ref.SourceRel, err)
		}
		if parent := filepath.Dir(ref.SourceRel); parent != "." {
			if err := ensureNoSymlinkDirRoot(srcRoot, parent, false, 0, false); err != nil {
				return fmt.Errorf("group attachment %q parent: %w", ref.SourceRel, err)
			}
		}
		attInfo, exactAtt, _, err := lookupExactDirEntryRoot(srcRoot, filepath.Dir(ref.SourceRel), filepath.Base(ref.SourceRel))
		if err != nil {
			return fmt.Errorf("group attachment %q: %w", ref.SourceRel, err)
		}
		if !exactAtt {
			return fmt.Errorf("group attachment %q: %w", ref.SourceRel, os.ErrNotExist)
		}
		if attInfo.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: group attachment %q is a symlink", ErrSymlinkEscape, ref.SourceRel)
		}
		if !attInfo.Mode().IsRegular() {
			return fmt.Errorf("%w: group attachment %q is not a regular file", ErrInvalidLegacyData, ref.SourceRel)
		}
	}
	return nil
}

// verifyMigratedOutputsOnDisk strictly re-verifies ALL required migrated filesystem outputs
// (existence, non-symlink regular file, exact bytes, AND exact 0700/0600 modes for connector
// directories, credentials, and send helpers) BEFORE fast-path AlreadyImported=true is returned (R2-02, R2-03).
func verifyMigratedOutputsOnDisk(legacyDataDir, targetDataDir string, plan pendingCopyPlan, copyMemory, copyConns bool) error {
	needsAny := (copyMemory && len(plan.BotIDs) > 0) ||
		(copyConns && len(plan.ManagedConnectors) > 0) ||
		len(plan.GroupAttachments) > 0
	if !needsAny {
		return nil
	}
	if strings.TrimSpace(targetDataDir) == "" {
		return fmt.Errorf("%w: target data dir is required to verify migrated outputs", ErrInvalidOptions)
	}
	absLegacyDir, err := canonicalizeMaybeNonExistentPath(legacyDataDir)
	if err != nil {
		return err
	}
	absTargetDir, err := canonicalizeMaybeNonExistentPath(targetDataDir)
	if err != nil {
		return err
	}
	if isSameDataDir(absLegacyDir, absTargetDir) {
		if err := validateRequiredSourceFiles(absLegacyDir, plan, copyMemory, copyConns); err != nil {
			return err
		}
		if copyConns && len(plan.ManagedConnectors) > 0 {
			srcRoot, err := os.OpenRoot(absLegacyDir)
			if err != nil {
				return fmt.Errorf("verify open legacy root: %w", err)
			}
			defer srcRoot.Close()
			for _, ref := range plan.ManagedConnectors {
				if err := validateInPlaceConnectorFiles(srcRoot, ref, true); err != nil {
					return err
				}
			}
		}
		return nil
	}
	srcRoot, err := os.OpenRoot(absLegacyDir)
	if err != nil {
		return fmt.Errorf("verify open legacy root: %w", err)
	}
	defer srcRoot.Close()
	dstRoot, err := os.OpenRoot(absTargetDir)
	if err != nil {
		return fmt.Errorf("verify open target root: %w", err)
	}
	defer dstRoot.Close()

	// R19-01: Enforce kernel-exact sibling collision checks AND physical inode distinctness across
	// BOTH srcRoot and dstRoot during fast-path completion verification so distinct bot IDs or
	// destination files aliasing the same inode can NEVER pass ordinary retry!
	if len(plan.BotIDs) > 0 {
		if err := validateDistinctBotMemoryDirsOnRoot(srcRoot, plan.BotIDs, false); err != nil {
			return err
		}
		if err := validateDistinctBotMemoryDirsOnRoot(dstRoot, plan.BotIDs, true); err != nil {
			return err
		}
	}
	if err := probeSiblingCollisionsOnFS(absTargetDir, absLegacyDir, collectBasicPlanSiblingGroups(plan, copyConns)); err != nil {
		return err
	}

	type verifiedDestFile struct {
		path string
		info os.FileInfo
	}
	var seenDestFiles []verifiedDestFile

	verifyFileBytes := func(relDst string, wantBytes []byte, exactMode os.FileMode, checkExactMode bool, enforcePrivateParent bool) error {
		if err := rejectRawDotDotOrTrailingSep(relDst, false); err != nil {
			return err
		}
		cleaned := filepath.Clean(relDst)
		if parent := filepath.Dir(cleaned); parent != "." {
			if err := ensureNoSymlinkDirRoot(dstRoot, parent, false, 0, enforcePrivateParent); err != nil {
				return err
			}
		}
		info, exactDst, caseConflict, err := lookupExactDirEntryRoot(dstRoot, filepath.Dir(cleaned), filepath.Base(cleaned))
		if err != nil {
			return err
		}
		if !exactDst {
			if caseConflict != "" {
				return fmt.Errorf("%w: destination %q collides with pre-existing %q", ErrFileConflict, cleaned, caseConflict)
			}
			return os.ErrNotExist
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: destination %q is a symlink", ErrSymlinkEscape, cleaned)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: destination %q is not a regular file", ErrFileConflict, cleaned)
		}
		if checkExactMode && info.Mode().Perm() != exactMode {
			return fmt.Errorf("%w: destination %q has mode %#o (expected %#o)", ErrInvalidPermissions, cleaned, info.Mode().Perm(), exactMode)
		}
		for _, prev := range seenDestFiles {
			if prev.path != cleaned && os.SameFile(prev.info, info) {
				return fmt.Errorf("%w: distinct destination files %q and %q resolve to the same physical file on disk", ErrFileConflict, prev.path, cleaned)
			}
		}
		seenDestFiles = append(seenDestFiles, verifiedDestFile{path: cleaned, info: info})
		f, err := dstRoot.Open(cleaned)
		if err != nil {
			return err
		}
		got, rErr := io.ReadAll(f)
		_ = f.Close()
		if rErr != nil {
			return rErr
		}
		if !bytes.Equal(got, wantBytes) {
			return fmt.Errorf("%w: destination %q content diverged", ErrFileConflict, cleaned)
		}
		return nil
	}

	if copyMemory {
		if err := validateDistinctBotMemoryDirsOnRoot(srcRoot, plan.BotIDs, false); err != nil {
			return err
		}
		for _, botID := range plan.BotIDs {
			if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
				return err
			}
			relMemDir := filepath.Join("bots", botID, "memory")
			if err := ensureNoSymlinkDirRoot(srcRoot, relMemDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return fmt.Errorf("verify bot %s memory source: %w", botID, err)
			}
			if err := walkSubtreeRoot(srcRoot, relMemDir, func(childRel string, info os.FileInfo) error {
				if info.Mode()&os.ModeSymlink != 0 {
					return fmt.Errorf("%w: bot %s memory source %q is a symlink", ErrSymlinkEscape, botID, childRel)
				}
				if info.IsDir() {
					return ensureNoSymlinkDirRoot(dstRoot, childRel, false, 0, false)
				}
				if !info.Mode().IsRegular() {
					return fmt.Errorf("%w: bot %s memory source %q is not a regular file", ErrInvalidLegacyData, botID, childRel)
				}
				sf, err := srcRoot.Open(childRel)
				if err != nil {
					return err
				}
				want, rErr := io.ReadAll(sf)
				_ = sf.Close()
				if rErr != nil {
					return rErr
				}
				return verifyFileBytes(childRel, want, 0o600, false, false)
			}); err != nil {
				return fmt.Errorf("verify bot %s memory output: %w", botID, err)
			}
		}
	}

	if copyConns {
		for _, ref := range plan.ManagedConnectors {
			if err := validateSafeSinglePathSegment("bot_id", ref.BotID); err != nil {
				return err
			}
			if err := validateSafeSinglePathSegment("connector_id", ref.ConnectorID); err != nil {
				return err
			}
			if err := validateConnectorCredentialVersion(ref.CredentialVersion); err != nil {
				return err
			}
			relConnDir := filepath.Join("bots", ref.BotID, "connectors", ref.ConnectorID)
			relCredFile := filepath.Join(relConnDir, ref.CredentialVersion)
			relSendFile := filepath.Join(relConnDir, "send")
			if err := ensureNoSymlinkDirRoot(srcRoot, relConnDir, false, 0, false); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return fmt.Errorf("%w: connector %s (%s) directory missing", ErrMissingConnectorCredential, ref.ConnectorID, relConnDir)
				}
				return fmt.Errorf("verify connector %s source dir: %w", ref.ConnectorID, err)
			}
			if err := ensureNoSymlinkDirRoot(dstRoot, relConnDir, false, 0, true); err != nil {
				return fmt.Errorf("verify connector %s destination dir: %w", ref.ConnectorID, err)
			}
			credInfo, exactCred, _, err := lookupExactDirEntryRoot(srcRoot, relConnDir, ref.CredentialVersion)
			if err != nil {
				return err
			}
			if !exactCred {
				return fmt.Errorf("%w: connector %s credential %s missing", ErrMissingConnectorCredential, ref.ConnectorID, ref.CredentialVersion)
			}
			if credInfo.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: connector %s credential %s is a symlink", ErrSymlinkEscape, ref.ConnectorID, ref.CredentialVersion)
			}
			if !credInfo.Mode().IsRegular() {
				return fmt.Errorf("%w: connector %s credential %s is not a regular file", ErrInvalidLegacyData, ref.ConnectorID, ref.CredentialVersion)
			}
			sf, err := srcRoot.Open(relCredFile)
			if err != nil {
				return err
			}
			wantCred, rErr := io.ReadAll(sf)
			_ = sf.Close()
			if rErr != nil {
				return rErr
			}
			if err := verifyFileBytes(relCredFile, wantCred, 0o600, true, true); err != nil {
				return fmt.Errorf("verify connector %s credential output: %w", ref.ConnectorID, err)
			}
			wantSend := []byte(buildConnectorSendScript(absTargetDir, ref.BotID, ref.ConnectorID))
			if err := verifyFileBytes(relSendFile, wantSend, 0o700, true, true); err != nil {
				return fmt.Errorf("verify connector %s send helper output: %w", ref.ConnectorID, err)
			}
		}
	}

	for _, ref := range plan.GroupAttachments {
		// R2-02 & R12-01: Validate raw path and EVERY source ancestor directory + leaf file inside srcRoot
		// before reading bytes so replacing an attachment parent dir with an internal symlink or "."
		// NEVER passes fast-path completion verification!
		if err := rejectRawDotDotOrTrailingSep(ref.SourceRel, false); err != nil {
			return fmt.Errorf("verify group attachment %q source: %w", ref.SourceRel, err)
		}
		if parent := filepath.Dir(ref.SourceRel); parent != "." {
			if err := ensureNoSymlinkDirRoot(srcRoot, parent, false, 0, false); err != nil {
				return fmt.Errorf("verify group attachment %q source parent: %w", ref.SourceRel, err)
			}
		}
		attInfo, exactAtt, _, err := lookupExactDirEntryRoot(srcRoot, filepath.Dir(ref.SourceRel), filepath.Base(ref.SourceRel))
		if err != nil {
			return fmt.Errorf("verify group attachment %q source: %w", ref.SourceRel, err)
		}
		if !exactAtt {
			return fmt.Errorf("verify group attachment %q source: %w", ref.SourceRel, os.ErrNotExist)
		}
		if attInfo.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: group attachment %q source is a symlink", ErrSymlinkEscape, ref.SourceRel)
		}
		if !attInfo.Mode().IsRegular() {
			return fmt.Errorf("%w: group attachment %q source is not a regular file", ErrInvalidLegacyData, ref.SourceRel)
		}
		sf, err := srcRoot.Open(ref.SourceRel)
		if err != nil {
			return fmt.Errorf("verify group attachment %q source: %w", ref.SourceRel, err)
		}
		want, rErr := io.ReadAll(sf)
		_ = sf.Close()
		if rErr != nil {
			return rErr
		}
		if err := verifyFileBytes(ref.DestRel, want, 0o600, false, false); err != nil {
			return fmt.Errorf("verify group attachment %q output: %w", ref.DestRel, err)
		}
	}
	return nil
}
