package importer

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	dbMarkerPrefix        = "import.legacy_07x.db."
	pendingMarkerPrefix   = "import.legacy_07x.pending."
	filesMarkerPrefix     = "import.legacy_07x.files."
	completeMarkerPrefix  = "import.legacy_07x.complete."
	fastIndexMarkerPrefix = "import.legacy_07x.fast."
	retentionPolicyKey    = "import.legacy_07x.retention_policy"
	legacyMetaPrefix      = "import.legacy_meta."
	localOwnerMemberID    = "mem_local_owner"
)

type persistedRetentionPolicy struct {
	RetainDays int    `json:"retain_days"`
	Cutoff     string `json:"cutoff,omitempty"`
}

type fastIndexRecord struct {
	SnapshotSHA256  string   `json:"snapshot_sha256"`
	PlanSHA256      string   `json:"plan_sha256,omitempty"`
	AttachmentPaths []string `json:"attachment_paths"`
}

type completionRecord struct {
	SourceDBPath string `json:"source_db_path"`
	SourceSHA256 string `json:"source_sha256"`
	PlanSHA256   string `json:"plan_sha256,omitempty"`
	CompletedAt  string `json:"completed_at"`
}

// computePendingCopyPlanSHA256 computes a canonical SHA-256 digest of plan's sorted copy
// inventory so cached fast-path verification detects tampered or emptied copy plans (P1-E).
func computePendingCopyPlanSHA256(plan pendingCopyPlan) string {
	botIDs := append([]string(nil), plan.BotIDs...)
	if botIDs == nil {
		botIDs = []string{}
	}
	sort.Strings(botIDs)

	conns := append([]managedConnectorRef(nil), plan.ManagedConnectors...)
	if conns == nil {
		conns = []managedConnectorRef{}
	}
	sort.Slice(conns, func(i, j int) bool {
		if conns[i].BotID != conns[j].BotID {
			return conns[i].BotID < conns[j].BotID
		}
		if conns[i].ConnectorID != conns[j].ConnectorID {
			return conns[i].ConnectorID < conns[j].ConnectorID
		}
		return conns[i].CredentialVersion < conns[j].CredentialVersion
	})

	atts := append([]pendingAttachmentRef(nil), plan.GroupAttachments...)
	if atts == nil {
		atts = []pendingAttachmentRef{}
	}
	sort.Slice(atts, func(i, j int) bool {
		if atts[i].AttachmentID != atts[j].AttachmentID {
			return atts[i].AttachmentID < atts[j].AttachmentID
		}
		if atts[i].SourceRel != atts[j].SourceRel {
			return atts[i].SourceRel < atts[j].SourceRel
		}
		return atts[i].DestRel < atts[j].DestRel
	})

	canonical := pendingCopyPlan{
		Version:           plan.Version,
		SnapshotSHA256:    plan.SnapshotSHA256,
		BotIDs:            botIDs,
		ManagedConnectors: conns,
		GroupAttachments:  atts,
	}
	raw, _ := json.Marshal(canonical)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

type stageHeartbeat struct {
	mu       sync.Mutex
	emit     func(stage, detail string)
	stage    string
	detail   string
	stopCh   chan struct{}
	doneCh   chan struct{}
	stopOnce sync.Once
}

func startStageHeartbeat(emit func(stage, detail string), interval time.Duration) *stageHeartbeat {
	if emit == nil {
		return nil
	}
	if interval <= 0 {
		interval = 5 * time.Second
	}
	h := &stageHeartbeat{
		emit:   emit,
		stage:  "starting",
		detail: "preparing legacy migration",
		stopCh: make(chan struct{}),
		doneCh: make(chan struct{}),
	}
	go func() {
		defer close(h.doneCh)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-h.stopCh:
				return
			case <-ticker.C:
				h.mu.Lock()
				st, det := h.stage, h.detail
				if st != "" && st != "complete" {
					h.emit(st, det+" (in progress)")
				}
				h.mu.Unlock()
			}
		}
	}()
	return h
}

func (h *stageHeartbeat) Emit(stage, detail string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.stage = stage
	h.detail = detail
	h.emit(stage, detail)
	h.mu.Unlock()
}

func (h *stageHeartbeat) Stop() {
	if h == nil {
		return
	}
	h.stopOnce.Do(func() {
		close(h.stopCh)
		<-h.doneCh
	})
}

// Import executes a strictly read-only, single-transaction, idempotent import from a
// legacy 0.7.x gian.db (and legacy data directory) into a clean 0.8.0 SQLite DB.
//
// Guarantees:
//   - P0-01: Never opens the original legacy DB file through SQLite; stages an isolated
//     0700 temp copy (DB + WAL + SHM), verifies source stability, and removes temp dir on return.
//   - P0-02: Fingerprints the complete source snapshot (DB + WAL + JSON configs + file manifests)
//     and tracks DB vs filesystem copy completion separately so failed file copies retry cleanly.
//   - P0-03: Preserves NULL workspace_id directly on Unfiled sessions (no synthetic deletable workspace).
//   - P0-04: Preserves session-scoped composite identities for trace_events and proxy_interactions.
//   - P0-05: Joins pa_channel_epochs with pa_dm_lifetimes to isolate bot conversations and preserve
//     author, thread roots, membership generations, attachments, and read cursors.
//   - P0-06: Maps TS TranslationRecord.text as translated_text and preserves source/translated documents.
//   - P0-07: Preserves settings.json precedence, home.kind:"custom", and all legacy fields losslessly.
//   - P1-11: Streams rows, validates event_storage_meta, preserves event sequence gaps, and reconciles
//     row counts + artifact byte totals before commit.
func Import(ctx context.Context, target *sqlite.DB, opts Options) (*ImportReport, error) {
	started := time.Now().UTC()
	if target == nil {
		return nil, fmt.Errorf("%w: target 0.8.0 database is required", ErrInvalidOptions)
	}
	if opts.LegacyDBPath == "" || strings.TrimSpace(opts.LegacyDBPath) == "" {
		return nil, fmt.Errorf("%w: LegacyDBPath is required", ErrInvalidOptions)
	}
	// R8-01: Reject ambiguous leading/trailing whitespace on user/API path inputs instead of
	// silently stripping whitespace and opening a different sibling file!
	if opts.LegacyDBPath != strings.TrimSpace(opts.LegacyDBPath) {
		return nil, fmt.Errorf("%w: LegacyDBPath %q must not have leading or trailing whitespace", ErrInvalidOptions, opts.LegacyDBPath)
	}
	if strings.HasSuffix(opts.LegacyDBPath, "/") || strings.HasSuffix(opts.LegacyDBPath, string(filepath.Separator)) {
		return nil, fmt.Errorf("%w: LegacyDBPath %q must not end with a directory separator", ErrInvalidOptions, opts.LegacyDBPath)
	}
	if opts.LegacyDataDir != strings.TrimSpace(opts.LegacyDataDir) {
		return nil, fmt.Errorf("%w: LegacyDataDir %q must not have leading or trailing whitespace", ErrInvalidOptions, opts.LegacyDataDir)
	}
	if opts.TargetDataDir != strings.TrimSpace(opts.TargetDataDir) {
		return nil, fmt.Errorf("%w: TargetDataDir %q must not have leading or trailing whitespace", ErrInvalidOptions, opts.TargetDataDir)
	}
	if opts.RetainDays < 0 || opts.RetainDays > MaxRetainDays {
		return nil, fmt.Errorf("%w: RetainDays must be between 0 and %d (got %d)", ErrInvalidOptions, MaxRetainDays, opts.RetainDays)
	}
	stageHB := startStageHeartbeat(opts.Progress, 5*time.Second)
	defer stageHB.Stop()
	emitProgress := func(stage, detail string) {
		stageHB.Emit(stage, detail)
	}
	emitProgress("starting", "preparing legacy database import")
	// R7-02 & R8-04: Reject SQLite file: URIs and bare :memory: sentinels immediately before any
	// path canonicalization (note: a physical path with basename ":memory:" still proceeds
	// to verifyTargetOwnershipAndIsolation FIRST so same-file isolation runs unconditionally!).
	if strings.HasPrefix(strings.ToLower(opts.LegacyDBPath), "file:") || strings.EqualFold(opts.LegacyDBPath, ":memory:") {
		return nil, fmt.Errorf("%w: unsupported LegacyDBPath %q", ErrInvalidOptions, opts.LegacyDBPath)
	}

	// R2-01 & R8-01 & R11-01 & R12-02: Canonicalize EXACT legacy DB file path (resolving symlinks,
	// preserving exact bytes, rejecting directory-only symlink targets) BEFORE isolation checks,
	// WAL sidecar staging, and source snapshot fingerprinting!
	absLegacyDB, err := sqlite.CanonicalizeFilePath(opts.LegacyDBPath)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve legacy path: %w", ErrInvalidOptions, err)
	}
	if target.Writer() == nil || target.Reader() == nil {
		return nil, fmt.Errorf("%w: target database requires both writer and reader handles", ErrInvalidOptions)
	}

	// R9-03 & R10-02: Atomically inspect the writer pool under sqlite.WithPoolInspectLock
	// and retain ONE pinned writer *sql.Conn for the ENTIRE import lifecycle (ownership check,
	// marker reads, import transaction, verification, and final completion marker writes)
	// without risking hold-and-wait deadlock across concurrent inspectors!
	writerConn, targetMainPath, err := pinAndVerifyTarget(ctx, target, absLegacyDB)
	if err != nil {
		return nil, err
	}
	defer writerConn.Close()

	// R7-02 & R8-04: Reuse the exact shared classifier after same-file isolation has been verified!
	if sqlite.IsUnsupportedDatabasePath(opts.LegacyDBPath) || sqlite.IsUnsupportedDatabasePath(absLegacyDB) {
		return nil, fmt.Errorf("%w: unsupported LegacyDBPath %q", ErrInvalidOptions, opts.LegacyDBPath)
	}
	legacyDataDir := opts.LegacyDataDir
	if legacyDataDir == "" {
		legacyDataDir = filepath.Dir(absLegacyDB)
	} else {
		// R11-01 & R11-04: When LegacyDataDir is explicitly provided, resolve via strict POSIX
		// traversal and require it to exist and be a directory identically in DryRun and real Import!
		canonLegacyDir, cErr := canonicalizeMaybeNonExistentPath(legacyDataDir)
		if cErr != nil {
			return nil, fmt.Errorf("%w: resolve legacy data dir %q: %w", ErrInvalidOptions, legacyDataDir, cErr)
		}
		dirInfo, statErr := os.Stat(canonLegacyDir)
		if statErr != nil {
			return nil, fmt.Errorf("%w: LegacyDataDir %q does not exist: %w", ErrInvalidOptions, opts.LegacyDataDir, statErr)
		}
		if !dirInfo.IsDir() {
			return nil, fmt.Errorf("%w: LegacyDataDir %q is not a directory", ErrInvalidOptions, opts.LegacyDataDir)
		}
		legacyDataDir = canonLegacyDir
	}
	// R2-03 & R6-01 & R6-02 & R7-01 & R8-01: Deterministically derive targetDataDir from a real
	// file-backed target database directory when omitted (exact targetMainPath == "" indicates a
	// genuine SQLite in-memory/temporary DB, which refuses omitted TargetDataDir when any
	// file migration is needed), then canonicalize targetDataDir ONCE.
	targetDataDir := opts.TargetDataDir
	if targetDataDir == "" && targetMainPath != "" && !sqlite.IsUnsupportedDatabasePath(targetMainPath) {
		targetDataDir = filepath.Dir(targetMainPath)
	}
	if targetDataDir != "" {
		canonTarget, cErr := canonicalizeMaybeNonExistentPath(targetDataDir)
		if cErr != nil {
			return nil, fmt.Errorf("%w: resolve target data dir: %w", ErrInvalidOptions, cErr)
		}
		if info, statErr := os.Stat(canonTarget); statErr == nil && !info.IsDir() {
			return nil, fmt.Errorf("%w: TargetDataDir %q is not a directory", ErrInvalidOptions, opts.TargetDataDir)
		}
		targetDataDir = canonTarget
	}

	// P1-06 & P1-B: Reject incompatible retention policy changes against an already-populated
	// target DB and reuse any persisted retention cutoff on retries & --force-reverify.
	persistedRet, err := checkCompatibleRetentionPolicy(ctx, writerConn, opts.RetainDays)
	if err != nil {
		return nil, err
	}

	// P1-01 & P1-E: Check fast-path completion marker strictly BEFORE opening or staging any WAL
	// snapshot so unchanged completed re-imports stay <1s even with a non-empty -wal file, while
	// binding the authoritative copy-plan SHA-256 digest to the completion record!
	if !opts.Force && !opts.DryRun && !opts.ForceReverify {
		earlyReport := &ImportReport{
			DryRun:       false,
			RetainDays:   opts.RetainDays,
			SourceDBPath: absLegacyDB,
			StartedAt:    started,
		}
		if persistedRet != nil {
			earlyReport.RetentionCutoff = persistedRet.Cutoff
		}
		preKey, preDB, preWAL, preErr := computePreOpenFastMarkerKey(
			absLegacyDB, legacyDataDir, targetDataDir,
			opts.CopyBotMemory, opts.CopyConnectorCredentials, opts.RetainDays,
		)
		if preErr != nil {
			earlyReport.DurationMs = time.Since(started).Milliseconds()
			return earlyReport, fmt.Errorf("importer: fingerprint legacy source: %w", preErr)
		}
		if fastRaw, foundFast, qErr := getMainConfigRaw(ctx, writerConn, fastIndexMarkerPrefix+preKey); qErr == nil && foundFast {
			var idxRec fastIndexRecord
			if decErr := decodeStrictJSONValue(fastRaw, "fast_index_marker", &idxRec); decErr == nil && idxRec.SnapshotSHA256 != "" && idxRec.PlanSHA256 != "" {
				recomputedSHA, fpErr := computeCompleteSourceSnapshotSHA256(
					absLegacyDB, legacyDataDir, targetDataDir,
					opts.CopyBotMemory, opts.CopyConnectorCredentials, opts.RetainDays,
					&preDB, &preWAL, idxRec.AttachmentPaths,
				)
				if fpErr != nil {
					earlyReport.DurationMs = time.Since(started).Milliseconds()
					return earlyReport, fmt.Errorf("importer: fingerprint legacy source: %w", fpErr)
				}
				earlyReport.SourceSHA256 = recomputedSHA
				if recomputedSHA == idxRec.SnapshotSHA256 {
					completeKey := completeMarkerPrefix + recomputedSHA
					pendingKey := pendingMarkerPrefix + recomputedSHA
					if compRaw, done, cErr := getMainConfigRaw(ctx, writerConn, completeKey); cErr == nil && done {
						var compRec completionRecord
						if decCompErr := decodeStrictJSONValue(compRaw, "completion_marker", &compRec); decCompErr == nil && compRec.PlanSHA256 != "" {
							if compRec.PlanSHA256 != idxRec.PlanSHA256 || compRec.SourceSHA256 != recomputedSHA {
								earlyReport.DurationMs = time.Since(started).Milliseconds()
								return earlyReport, fmt.Errorf("%w: completion record plan digest mismatch", ErrReconciliationFailed)
							}
							persistedPlan, planErr := loadPersistedPendingCopyPlanBasic(ctx, writerConn, pendingKey, recomputedSHA)
							if planErr != nil {
								earlyReport.DurationMs = time.Since(started).Milliseconds()
								return earlyReport, planErr
							}
							if computePendingCopyPlanSHA256(persistedPlan) != idxRec.PlanSHA256 {
								earlyReport.DurationMs = time.Since(started).Milliseconds()
								return earlyReport, fmt.Errorf("%w: persisted pending copy plan digest diverges from completion record", ErrReconciliationFailed)
							}
							if verifyErr := verifyMigratedOutputsOnDisk(legacyDataDir, targetDataDir, persistedPlan, opts.CopyBotMemory, opts.CopyConnectorCredentials); verifyErr != nil {
								earlyReport.DurationMs = time.Since(started).Milliseconds()
								return earlyReport, verifyErr
							}
							// P0-03: Confirm legacy DB and WAL stayed quiescent during fast-path check.
							postDB, err1 := fingerprintSQLiteFileLight(absLegacyDB)
							postWAL, err2 := fingerprintSQLiteFileLight(absLegacyDB + "-wal")
							if err1 != nil || err2 != nil || postDB != preDB || postWAL != preWAL {
								earlyReport.DurationMs = time.Since(started).Milliseconds()
								return earlyReport, ErrSourceMutated
							}
							snapPath, snapDB, snapWAL := absLegacyDB, preDB, preWAL
							earlyReport.VerifySourceUnchanged = func() error {
								return verifyLiveSourceFingerprint(snapPath, snapDB, snapWAL)
							}
							earlyReport.AlreadyImported = true
							earlyReport.DBImported = true
							earlyReport.FilesCopied = true
							earlyReport.DurationMs = time.Since(started).Milliseconds()
							earlyReport.Reconciliation = ReconciliationSummary{
								CachedMarkerHit: true,
								DBVerified:      false,
								Verified:        true,
							}
							emitProgress("complete", "already imported (cached marker)")
							return earlyReport, nil
						}
					}
				}
			}
		}
	}

	// P0-01 & P0-03 & P1-01 & R2-01: Open legacy DB strictly read-only (direct mode=ro when
	// no non-empty -wal; APFS CoW / single-pass isolated temp snapshot when -wal is present).
	emitProgress("starting", "opening legacy database snapshot")
	legacy, err := openLegacySnapshot(ctx, absLegacyDB)
	if err != nil {
		return nil, err
	}
	defer legacy.Close()

	// P1-11: Validate legacy migration state before reading data.
	if err := legacy.validateMigrationState(ctx); err != nil {
		return nil, err
	}

	// R2-05: Collect referenced attachment storage paths from the isolated snapshot so ANY attachment
	// byte modification changes snapshotSHA and never falsely returns AlreadyImported=true!
	attachmentPaths, err := collectLegacyAttachmentPaths(ctx, legacy)
	if err != nil {
		return nil, err
	}

	var retention retentionPolicy
	var cutoffStr string
	if opts.RetainDays > 0 {
		if persistedRet != nil && persistedRet.Cutoff != "" {
			// P1-B: Reuse the exact persisted retention cutoff on retries & --force-reverify so
			// verifying days later checks the exact originally imported session set!
			parsedCutoff, parseErr := parseNormalizedTimestampInstant(persistedRet.Cutoff)
			if parseErr != nil {
				return nil, fmt.Errorf("%w: invalid persisted retention cutoff %q: %v", ErrReconciliationFailed, persistedRet.Cutoff, parseErr)
			}
			retention = retentionPolicy{
				enabled: true,
				days:    opts.RetainDays,
				cutoff:  parsedCutoff.UTC(),
			}
			cutoffStr = persistedRet.Cutoff
		} else {
			nowFn := opts.Now
			if nowFn == nil {
				nowFn = time.Now
			}
			retention = retentionPolicy{
				enabled: true,
				days:    opts.RetainDays,
				cutoff:  nowFn().UTC().Add(-time.Duration(opts.RetainDays) * 24 * time.Hour),
			}
			cutoffStr = retention.cutoff.UTC().Format(time.RFC3339Nano)
		}
	}

	snapPath, snapDB, snapWAL := legacy.sourceDBPath, legacy.preDB, legacy.preWAL
	report := &ImportReport{
		DryRun:          opts.DryRun,
		RetainDays:      opts.RetainDays,
		RetentionCutoff: cutoffStr,
		SourceDBPath:    absLegacyDB,
		StartedAt:       started,
		TablesInspected: legacy.tableList(),
		VerifySourceUnchanged: func() error {
			return verifyLiveSourceFingerprint(snapPath, snapDB, snapWAL)
		},
	}

	// P0-02 & P0-03 & P0-2c & R2-02 & R2-03 & R2-05: Bind snapshot fingerprint strictly to the
	// EXACT staged (legacy.preDB, legacy.preWAL) snapshot state + config/memory/connector/attachment manifests!
	snapshotSHA, err := computeCompleteSourceSnapshotSHA256(
		absLegacyDB, legacyDataDir, targetDataDir,
		opts.CopyBotMemory, opts.CopyConnectorCredentials, opts.RetainDays,
		&legacy.preDB, &legacy.preWAL, attachmentPaths,
	)
	if err != nil {
		report.DurationMs = time.Since(started).Milliseconds()
		return report, fmt.Errorf("importer: fingerprint legacy source: %w", err)
	}
	fastPreKey, err := computeCompleteSourceSnapshotSHA256(
		absLegacyDB, legacyDataDir, targetDataDir,
		opts.CopyBotMemory, opts.CopyConnectorCredentials, opts.RetainDays,
		&legacy.preDB, &legacy.preWAL, nil,
	)
	if err != nil {
		report.DurationMs = time.Since(started).Milliseconds()
		return report, fmt.Errorf("importer: compute fast index key: %w", err)
	}
	report.SourceSHA256 = snapshotSHA
	// R2-13: Automatically validate EVERY present timestamp column on EVERY streamed legacy row!
	legacy.report = report

	// Compute the authoritative expected copy inventory directly from the isolated legacy snapshot
	// so persisted pendingCopyPlan validation detects null/{}/incomplete/tampered plans (R2-03, R2-05)!
	expectedPlan, err := collectExpectedCopyPlan(ctx, legacy, legacyDataDir, snapshotSHA)
	if err != nil {
		return nil, err
	}

	// R2-03: If the migration plan requires ANY filesystem migration (bot memory, connector credentials,
	// or group attachments) and targetDataDir is still empty (e.g. :memory: target without TargetDataDir),
	// fail closed consistently across BOTH DryRun and real Import!
	needsFileMigration := (opts.CopyBotMemory && len(expectedPlan.BotIDs) > 0) ||
		(opts.CopyConnectorCredentials && len(expectedPlan.ManagedConnectors) > 0) ||
		len(expectedPlan.GroupAttachments) > 0
	if needsFileMigration && strings.TrimSpace(targetDataDir) == "" {
		report.DurationMs = time.Since(started).Milliseconds()
		return report, fmt.Errorf("%w: target data directory is required for requested filesystem migration", ErrInvalidOptions)
	}

	completeKey := completeMarkerPrefix + snapshotSHA
	dbKey := dbMarkerPrefix + snapshotSHA
	pendingKey := pendingMarkerPrefix + snapshotSHA
	filesKey := filesMarkerPrefix + snapshotSHA
	fastKey := fastIndexMarkerPrefix + fastPreKey

	if !opts.Force && !opts.DryRun {
		// R9-02 & R9-03: Read completion markers strictly from main.config on the pinned writerConn
		// so temp.config can NEVER shadow or forge completion state!
		_, done, err := getMainConfigRaw(ctx, writerConn, completeKey)
		if err != nil {
			return nil, fmt.Errorf("importer: check completion marker: %w", err)
		}
		if done {
			// P2-1 & P1-03: Validate persisted copy plan and migrated disk outputs; ONLY re-scan
			// and report DBVerified=true when ForceReverify is requested. On a pure cached marker
			// hit, honestly report CachedMarkerHit=true and DBVerified=false.
			persistedPlan, planErr := loadAndValidatePendingCopyPlan(ctx, writerConn, pendingKey, snapshotSHA, expectedPlan)
			if planErr != nil {
				report.DurationMs = time.Since(started).Milliseconds()
				return report, planErr
			}
			if verifyErr := verifyMigratedOutputsOnDisk(legacyDataDir, targetDataDir, persistedPlan, opts.CopyBotMemory, opts.CopyConnectorCredentials); verifyErr != nil {
				report.DurationMs = time.Since(started).Milliseconds()
				return report, verifyErr
			}
			if opts.ForceReverify {
				emitProgress("verifying", "re-verifying committed database against legacy source")
				if verifyErr := verifyCommittedTargetAgainstLegacy(
					ctx, writerConn, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, report,
				); verifyErr != nil {
					report.DurationMs = time.Since(started).Milliseconds()
					return report, verifyErr
				}
				report.Reconciliation.DBVerified = true
			} else {
				report.Reconciliation.CachedMarkerHit = true
				report.Reconciliation.DBVerified = false
			}
			if err := legacy.checkSourceUnchanged(); err != nil {
				report.DurationMs = time.Since(started).Milliseconds()
				return report, err
			}
			report.AlreadyImported = true
			report.DBImported = true
			report.FilesCopied = true
			report.Reconciliation.Verified = true
			report.DurationMs = time.Since(started).Milliseconds()
			emitProgress("complete", "already imported")
			return report, nil
		}
	}

	// Check whether the DB portion already committed from an earlier attempt whose file copy failed (P0-02, R2-03, R9-02).
	dbAlreadyCommitted := false
	if !opts.Force && !opts.DryRun {
		_, found, err := getMainConfigRaw(ctx, writerConn, dbKey)
		if err != nil {
			return nil, fmt.Errorf("importer: check db marker: %w", err)
		}
		if found {
			dbAlreadyCommitted = true
			report.DBImported = true
		}
	}

	plan := pendingCopyPlan{
		Version:           1,
		SnapshotSHA256:    snapshotSHA,
		BotIDs:            []string{},
		ManagedConnectors: []managedConnectorRef{},
		GroupAttachments:  []pendingAttachmentRef{},
	}

	if !dbAlreadyCommitted {
		// R15-02 & R15-05: Validate ALL deterministic filesystem constraints (safe path segments for
		// every bot/connector/attachment, source files, and case-folding collisions on destination)
		// strictly BEFORE opening or committing the target DB transaction in BOTH DryRun and real Import!
		if err := validateFilesystemPreflight(legacyDataDir, targetDataDir, expectedPlan, opts.CopyBotMemory, opts.CopyConnectorCredentials); err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
		tx, err := writerConn.BeginTx(ctx, nil)
		if err != nil {
			return nil, fmt.Errorf("importer: begin target transaction: %w", err)
		}
		committed := false
		defer func() {
			if !committed {
				_ = tx.Rollback()
			}
		}()

		projPlan, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, reconcileExpected, err := runImportProjectionTx(
			ctx, tx, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, false, emitProgress, report,
		)
		if err != nil {
			return report, err
		}
		if err := legacy.checkSourceUnchanged(); err != nil {
			return report, err
		}
		plan.BotIDs = projPlan.BotIDs
		plan.ManagedConnectors = projPlan.ManagedConnectors
		plan.GroupAttachments = projPlan.GroupAttachments

		// R2-11 & R15-08 & R16-06 & R19-03: Invalidate search backfill completion state atomically
		// inside the import transaction STRICTLY BEFORE reconciliation, verifying RowsAffected() == 1
		// and direct read-back confirming main.config['search.backfill_complete'] == '0'!
		if !opts.DryRun {
			if err := writeAndVerifyMainConfigMarkerTx(ctx, tx, "search.backfill_complete", "0"); err != nil {
				return report, err
			}
		}

		// 11. R2-13 & R2-04 & P1-11 & P0-2c: Reject malformed timestamps and reconcile streaming
		// digests + PRAGMA foreign_key_check + PRAGMA quick_check before commit!
		emitProgress("verifying", "reconciling migrated tables and checking integrity")
		if report.fatalDataErr != nil {
			return report, report.fatalDataErr
		}
	if err := reconcileImportOnQuerierWithProgress(ctx, tx, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, reconcileExpected, emitProgress, report); err != nil {
			return report, err
		}

		if opts.DryRun {
			_ = tx.Rollback()
			report.Reconciliation.Verified = true
			report.DurationMs = time.Since(started).Milliseconds()
			return report, nil
		}

		// R2-03 & R2-05: Normalize nil slices to empty arrays & persist exact versioned pending copy plan!
		if plan.BotIDs == nil {
			plan.BotIDs = []string{}
		}
		if plan.ManagedConnectors == nil {
			plan.ManagedConnectors = []managedConnectorRef{}
		}
		if plan.GroupAttachments == nil {
			plan.GroupAttachments = []pendingAttachmentRef{}
		}
		plan.Version = 1
		plan.SnapshotSHA256 = snapshotSHA
		planPayload, err := json.Marshal(plan)
		if err != nil {
			return nil, fmt.Errorf("importer: marshal pending copy plan: %w", err)
		}
		if err := writeAndVerifyMainConfigMarkerTx(ctx, tx, pendingKey, string(planPayload)); err != nil {
			return report, err
		}

		// P1-06: Persist effective retention policy & cutoff atomically inside the transaction.
		retPolicyPayload, _ := json.Marshal(persistedRetentionPolicy{
			RetainDays: opts.RetainDays,
			Cutoff:     cutoffStr,
		})
		if err := writeAndVerifyMainConfigMarkerTx(ctx, tx, retentionPolicyKey, string(retPolicyPayload)); err != nil {
			return report, err
		}

		// Mark DB portion complete inside the atomic transaction (NOT the full completion marker yet, P0-02, R19-03).
		dbMarkerPayload, _ := json.Marshal(map[string]any{
			"source_db_path": absLegacyDB,
			"source_sha256":  snapshotSHA,
			"imported_at":    time.Now().UTC().Format(time.RFC3339),
		})
		if err := writeAndVerifyMainConfigMarkerTx(ctx, tx, dbKey, string(dbMarkerPayload)); err != nil {
			return report, err
		}

		// P0-03: Revalidate live legacy DB + WAL quiescence immediately before commit (for BOTH
		// direct and WAL-mode imports) so stale snapshots are NEVER committed with a mismatched state!
		if err := legacy.checkSourceUnchanged(); err != nil {
			return report, err
		}

		// R17-06 & R19-03: Re-verify ALL persisted markers and search.backfill_complete strictly AFTER
		// all marker writes and immediately BEFORE tx.Commit() so any AFTER INSERT/UPDATE trigger on
		// main.config that mutates/deletes a marker or restores backfill state rolls back atomically!
		for _, chk := range []struct {
			key  string
			want string
		}{
			{pendingKey, string(planPayload)},
			{retentionPolicyKey, string(retPolicyPayload)},
			{dbKey, string(dbMarkerPayload)},
			{"search.backfill_complete", "0"},
		} {
			got, found, rErr := getMainConfigRaw(ctx, tx, chk.key)
			if rErr != nil {
				return report, fmt.Errorf("%w: final verify main.config[%q]: %v", ErrReconciliationFailed, chk.key, rErr)
			}
			if !found || got != chk.want {
				return report, fmt.Errorf("%w: main.config[%q] mutated before commit (found=%v got=%q want=%q)", ErrReconciliationFailed, chk.key, found, got, chk.want)
			}
		}

		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("importer: commit target transaction: %w", err)
		}
		committed = true
		report.DBImported = true
	} else {
		// R2-03 & R2-05 & R9-02 & R14-07: Validate persisted pending plan AND re-verify committed DB state!
		plan, err = loadAndValidatePendingCopyPlan(ctx, writerConn, pendingKey, snapshotSHA, expectedPlan)
		if err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
		if verifyErr := verifyCommittedTargetAgainstLegacy(
			ctx, writerConn, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, report,
		); verifyErr != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, verifyErr
		}
	}

	// Test seam to verify P0-02 partial-failure recovery.
	if opts.testAfterDBCommitHook != nil {
		if err := opts.testAfterDBCommitHook(); err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
	}

	emitProgress("copying files", "migrating bot memory, connectors, and attachments")
	if err := ctx.Err(); err != nil {
		report.DurationMs = time.Since(started).Milliseconds()
		return report, err
	}
	// Perform requested filesystem copies ONLY after DB commit; mark Verified & complete ONLY if ALL copies succeed (P0-02, R2-02, R2-03, R2-05).
	if opts.CopyBotMemory && len(plan.BotIDs) > 0 {
		if err := copyBotMemoryDirs(legacyDataDir, targetDataDir, plan.BotIDs, report); err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
	}
	if opts.CopyConnectorCredentials && len(plan.ManagedConnectors) > 0 {
		if err := copyManagedConnectorFiles(legacyDataDir, targetDataDir, plan.ManagedConnectors, report); err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
	}
	if len(plan.GroupAttachments) > 0 {
		if err := copyGroupAttachmentFiles(legacyDataDir, targetDataDir, plan.GroupAttachments, report); err != nil {
			report.DurationMs = time.Since(started).Milliseconds()
			return report, err
		}
	}
	report.FilesCopied = true

	// P0-03: Revalidate live legacy DB + WAL quiescence immediately before writing completion markers!
	if err := legacy.checkSourceUnchanged(); err != nil {
		report.FilesCopied = false
		report.DurationMs = time.Since(started).Milliseconds()
		return report, err
	}

	// R9-02 & R9-03 & P1-01 & P1-E: Re-verify main ownership and absence of attached DBs on the
	// exact same pinned writerConn, then persist filesKey, completeKey & fastKey atomically with
	// the canonical copy-plan SHA-256 digest bound into both completion & fast-index records!
	planSHA := computePendingCopyPlanSHA256(plan)
	donePayload, _ := json.Marshal(completionRecord{
		SourceDBPath: absLegacyDB,
		SourceSHA256: snapshotSHA,
		PlanSHA256:   planSHA,
		CompletedAt:  time.Now().UTC().Format(time.RFC3339),
	})
	attPathsCopy := append([]string(nil), attachmentPaths...)
	if attPathsCopy == nil {
		attPathsCopy = []string{}
	}
	fastPayload, _ := json.Marshal(fastIndexRecord{
		SnapshotSHA256:  snapshotSHA,
		PlanSHA256:      planSHA,
		AttachmentPaths: attPathsCopy,
	})
	if err := writeCompletionMarkersTx(ctx, writerConn, targetMainPath, filesKey, completeKey, string(donePayload), fastKey, string(fastPayload), !dbAlreadyCommitted); err != nil {
		report.FilesCopied = false
		report.DurationMs = time.Since(started).Milliseconds()
		return report, err
	}

	report.Reconciliation.Verified = true
	report.DurationMs = time.Since(started).Milliseconds()
	emitProgress("complete", fmt.Sprintf("imported %d sessions (%d pruned), %d events (%d pruned)", report.Counts.Sessions, report.Pruned.Sessions, report.Counts.Events, report.Pruned.Events))
	return report, nil
}

func collectLegacyAttachmentPaths(ctx context.Context, legacy *legacyReader) ([]string, error) {
	if !legacy.hasTable("pa_group_attachments") {
		return nil, nil
	}
	var out []string
	seenIDs := map[string]bool{}
	err := legacy.streamRows(ctx, `SELECT * FROM pa_group_attachments ORDER BY rowid ASC`, func(r map[string]any) error {
		// R13-01: Preserve exact non-empty raw attachment & channel IDs verbatim (never TrimSpace)
		// so distinct IDs like "a", "a ", and " a" never collide!
		attID := rowString(r, "id")
		chID := rowString(r, "channel_id")
		if attID == "" || chID == "" {
			return fmt.Errorf("%w: pa_group_attachments row has empty id or channel_id", ErrInvalidLegacyData)
		}
		if seenIDs[attID] {
			return fmt.Errorf("%w: duplicate pa_group_attachments id %q", ErrInvalidLegacyData, attID)
		}
		seenIDs[attID] = true
		// R12-01: Preserve exact storage_path bytes verbatim and fail closed on empty storage_path!
		sp := rowString(r, "storage_path")
		if sp == "" {
			return fmt.Errorf("%w: pa_group_attachments row %q has empty storage_path", ErrInvalidLegacyData, attID)
		}
		out = append(out, sp)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("importer: collect attachment paths: %w", err)
	}
	return out, nil
}

func collectExpectedCopyPlan(ctx context.Context, legacy *legacyReader, legacyDataDir, snapshotSHA string) (pendingCopyPlan, error) {
	plan := pendingCopyPlan{
		Version:           1,
		SnapshotSHA256:    snapshotSHA,
		BotIDs:            []string{},
		ManagedConnectors: []managedConnectorRef{},
		GroupAttachments:  []pendingAttachmentRef{},
	}
	knownBots := map[string]bool{}
	if legacy.hasTable("pa_bots") {
		if err := legacy.streamRows(ctx, `SELECT id FROM pa_bots`, func(r map[string]any) error {
			// R14-03 & R16-03: Preserve exact verbatim bot IDs and validate safe path segment unconditionally!
			id := rowString(r, "id")
			if id == "" {
				return fmt.Errorf("%w: pa_bots row has empty id", ErrInvalidLegacyData)
			}
			if err := validateSafeSinglePathSegment("bot_id", id); err != nil {
				return err
			}
			if knownBots[id] {
				return fmt.Errorf("%w: duplicate pa_bots id %q", ErrInvalidLegacyData, id)
			}
			knownBots[id] = true
			plan.BotIDs = append(plan.BotIDs, id)
			return nil
		}); err != nil {
			return pendingCopyPlan{}, err
		}
	}
	if legacy.hasTable("pa_connectors") {
		if err := legacy.streamRows(ctx, `SELECT * FROM pa_connectors`, func(r map[string]any) error {
			// R14-03 & R14-04 & R16-03 & R16-04: Validate EVERY connector ID (managed, unmanaged, and revoked)
			// and every non-empty credential_version unconditionally BEFORE DB commit!
			id := rowString(r, "id")
			botID := rowString(r, "bot_id")
			tokenHash := rowString(r, "token_hash")
			rawCredVer := rowString(r, "credential_version")
			revoked := strings.TrimSpace(rowString(r, "revoked_at"))
			if id == "" || botID == "" || !knownBots[botID] || tokenHash == "" {
				return fmt.Errorf("%w: pa_connectors row %q has empty id/token_hash or unknown bot_id %q", ErrInvalidLegacyData, id, botID)
			}
			if err := validateSafeSinglePathSegment("bot_id", botID); err != nil {
				return err
			}
			if err := validateSafeSinglePathSegment("connector_id", id); err != nil {
				return err
			}
			if rawCredVer != "" {
				if err := validateConnectorCredentialVersion(rawCredVer); err != nil {
					return err
				}
			}
			if rawCredVer != "" && revoked == "" {
				plan.ManagedConnectors = append(plan.ManagedConnectors, managedConnectorRef{
					BotID:             botID,
					ConnectorID:       id,
					CredentialVersion: rawCredVer,
				})
			}
			return nil
		}); err != nil {
			return pendingCopyPlan{}, err
		}
	}
	if legacy.hasTable("pa_group_attachments") {
		absLegacyDir := ""
		if strings.TrimSpace(legacyDataDir) != "" {
			var err error
			absLegacyDir, err = canonicalizeMaybeNonExistentPath(legacyDataDir)
			if err != nil {
				return pendingCopyPlan{}, err
			}
		}
		seenAttIDs := map[string]bool{}
		query := `SELECT id, channel_id, storage_path FROM pa_group_attachments` + legacy.creationOrder("pa_group_attachments")
		if err := legacy.streamRows(ctx, query, func(r map[string]any) error {
			// R13-01 & R16-03: Validate EVERY attachment ID unconditionally before DB commit!
			attID := rowString(r, "id")
			chID := rowString(r, "channel_id")
			if attID == "" || chID == "" {
				return fmt.Errorf("%w: pa_group_attachments row has empty id or channel_id", ErrInvalidLegacyData)
			}
			if err := validateSafeSinglePathSegment("attachment_id", attID); err != nil {
				return err
			}
			if seenAttIDs[attID] {
				return fmt.Errorf("%w: duplicate pa_group_attachments id %q", ErrInvalidLegacyData, attID)
			}
			seenAttIDs[attID] = true
			// R12-01: Preserve exact storage_path bytes verbatim and fail closed on empty storage_path!
			sp := rowString(r, "storage_path")
			if sp == "" {
				return fmt.Errorf("%w: pa_group_attachments row %q has empty storage_path", ErrInvalidLegacyData, attID)
			}
			if absLegacyDir != "" {
				rel, rErr := resolveAttachmentRelativePath(absLegacyDir, sp)
				if rErr != nil {
					return rErr
				}
				plan.GroupAttachments = append(plan.GroupAttachments, pendingAttachmentRef{
					AttachmentID: attID,
					SourceRel:    rel,
					DestRel:      rel,
				})
			}
			return nil
		}); err != nil {
			return pendingCopyPlan{}, err
		}
	}
	return plan, nil
}

func getMainConfigRaw(ctx context.Context, q sqlQuerier, key string) (string, bool, error) {
	var val string
	err := q.QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

// writeAndVerifyMainConfigMarkerTx upserts key=expectedVal in main.config and verifies BOTH
// RowsAffected() == 1 AND immediate read-back equality inside tx so BEFORE INSERT/UPDATE ...
// RAISE(IGNORE) triggers and mutating triggers ALWAYS fail closed and roll back (R19-03).
func writeAndVerifyMainConfigMarkerTx(ctx context.Context, tx *sql.Tx, key, expectedVal string) error {
	res, err := tx.ExecContext(ctx, `
		INSERT INTO main.config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, key, expectedVal)
	if err != nil {
		return fmt.Errorf("importer: write main.config[%q]: %w", key, err)
	}
	affected, affErr := res.RowsAffected()
	if affErr != nil || affected != 1 {
		return fmt.Errorf("%w: main.config[%q] write ignored or unexpected rows_affected=%d (err=%v)", ErrReconciliationFailed, key, affected, affErr)
	}
	got, found, rErr := getMainConfigRaw(ctx, tx, key)
	if rErr != nil {
		return fmt.Errorf("%w: verify main.config[%q]: %v", ErrReconciliationFailed, key, rErr)
	}
	if !found || got != expectedVal {
		return fmt.Errorf("%w: main.config[%q] read-back mismatch (found=%v got=%q want=%q)", ErrReconciliationFailed, key, found, got, expectedVal)
	}
	return nil
}

func verifyLiveSourceFingerprint(origPath string, preDB, preWAL lightFileFingerprint) error {
	curDB, err := fingerprintSQLiteFileLight(origPath)
	if err != nil {
		return err
	}
	curWAL, err := fingerprintSQLiteFileLight(origPath + "-wal")
	if err != nil {
		return err
	}
	if curDB != preDB || curWAL != preWAL {
		return ErrSourceMutated
	}
	return nil
}

func checkCompatibleRetentionPolicy(ctx context.Context, q sqlQuerier, requestedRetainDays int) (*persistedRetentionPolicy, error) {
	raw, found, err := getMainConfigRaw(ctx, q, retentionPolicyKey)
	if err != nil {
		return nil, fmt.Errorf("importer: read persisted retention policy: %w", err)
	}
	if !found {
		return nil, nil
	}
	var existing persistedRetentionPolicy
	if err := decodeStrictJSONValue(raw, "retention_policy", &existing); err != nil {
		return nil, fmt.Errorf("%w: invalid persisted retention policy: %v", ErrReconciliationFailed, err)
	}
	if existing.RetainDays != requestedRetainDays {
		return nil, fmt.Errorf("%w: target database was already migrated with retain_days=%d (requested retain_days=%d); use a fresh target database to change retention policy",
			ErrInvalidOptions, existing.RetainDays, requestedRetainDays)
	}
	if existing.RetainDays > 0 && strings.TrimSpace(existing.Cutoff) == "" {
		return nil, fmt.Errorf("%w: persisted retention policy missing cutoff for retain_days=%d", ErrReconciliationFailed, existing.RetainDays)
	}
	return &existing, nil
}

func loadPersistedPendingCopyPlanBasic(ctx context.Context, q sqlQuerier, pendingKey, wantSHA string) (pendingCopyPlan, error) {
	raw, found, err := getMainConfigRaw(ctx, q, pendingKey)
	if err != nil {
		return pendingCopyPlan{}, fmt.Errorf("importer: read pending copy plan: %w", err)
	}
	trimmed := trimRFC8259Whitespace(raw)
	if !found || trimmed == "" || trimmed == "null" {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan missing or null for snapshot %s", ErrReconciliationFailed, wantSHA)
	}
	obj, objErr := decodeStrictJSONRawMap(raw, "pending_copy_plan")
	if objErr != nil {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan is not a valid JSON object", ErrReconciliationFailed)
	}
	for _, reqField := range []string{"version", "snapshot_sha256", "bot_ids", "managed_connectors", "group_attachments"} {
		v, ok := obj[reqField]
		if !ok || trimRFC8259Whitespace(string(v)) == "null" {
			return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan missing required field %q", ErrReconciliationFailed, reqField)
		}
	}
	var plan pendingCopyPlan
	if err := decodeStrictJSONValue(raw, "pending_copy_plan", &plan); err != nil {
		return pendingCopyPlan{}, fmt.Errorf("%w: decode pending copy plan: %v", ErrReconciliationFailed, err)
	}
	if plan.Version != 1 || plan.SnapshotSHA256 != wantSHA {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan version/snapshot mismatch", ErrReconciliationFailed)
	}
	return plan, nil
}

func writeCompletionMarkersTx(ctx context.Context, writerConn *sql.Conn, expectedMainPath, filesKey, completeKey, payload, fastKey, fastPayload string, requireBackfillZero bool) error {
	tx, err := writerConn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("importer: begin completion marker tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	txMainPath, err := inspectTargetDBList(ctx, tx, "writer-complete")
	if err != nil {
		return err
	}
	if txMainPath != expectedMainPath {
		return fmt.Errorf("%w: writer completion main database changed (%q vs %q)", ErrInvalidOptions, txMainPath, expectedMainPath)
	}
	if err := verifyMainOwnershipOnQuerier(ctx, tx, "writer-complete"); err != nil {
		return err
	}
	// R18-04: Snapshot pre-marker search.backfill_complete state unconditionally (for BOTH initial
	// imports AND partial retries!) so any trigger fired by filesKey/completeKey that mutates or
	// restores backfill state is ALWAYS detected and rolled back!
	preBFVal, preBFFound, err := getMainConfigRaw(ctx, tx, "search.backfill_complete")
	if err != nil {
		return fmt.Errorf("importer: read pre-marker main.config['search.backfill_complete']: %w", err)
	}
	if requireBackfillZero && (!preBFFound || preBFVal != "0") {
		return fmt.Errorf("%w: main.config['search.backfill_complete'] = (%v,%q) before completion markers (expected '0')", ErrReconciliationFailed, preBFFound, preBFVal)
	}
	// R19-03 & P1-01: Verify RowsAffected() == 1 and immediate read-back for filesKey, completeKey, and fastKey!
	writes := []struct {
		k string
		v string
	}{
		{filesKey, payload},
		{completeKey, payload},
	}
	if fastKey != "" {
		writes = append(writes, struct{ k, v string }{fastKey, fastPayload})
	}
	for _, w := range writes {
		if err := writeAndVerifyMainConfigMarkerTx(ctx, tx, w.k, w.v); err != nil {
			return err
		}
	}
	// R19-03: Re-verify ALL markers immediately before commit in case a trigger on completeKey altered filesKey!
	for _, w := range writes {
		got, found, rErr := getMainConfigRaw(ctx, tx, w.k)
		if rErr != nil {
			return fmt.Errorf("%w: final verify main.config[%q]: %v", ErrReconciliationFailed, w.k, rErr)
		}
		if !found || got != w.v {
			return fmt.Errorf("%w: main.config[%q] mutated before commit (found=%v got=%q want=%q)", ErrReconciliationFailed, w.k, found, got, w.v)
		}
	}
	// R17-06 & R18-04: Verify search.backfill_complete was NOT mutated during completion marker writes!
	postBFVal, postBFFound, err := getMainConfigRaw(ctx, tx, "search.backfill_complete")
	if err != nil {
		return fmt.Errorf("importer: verify main.config['search.backfill_complete'] after completion markers: %w", err)
	}
	if preBFFound != postBFFound || preBFVal != postBFVal {
		return fmt.Errorf("%w: main.config['search.backfill_complete'] mutated during completion marker tx (before=(%v,%q) after=(%v,%q))",
			ErrReconciliationFailed, preBFFound, preBFVal, postBFFound, postBFVal)
	}
	if requireBackfillZero && (!postBFFound || postBFVal != "0") {
		return fmt.Errorf("%w: main.config['search.backfill_complete'] = %q after completion markers (expected '0')", ErrReconciliationFailed, postBFVal)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("importer: commit completion markers: %w", err)
	}
	committed = true
	return nil
}

func loadAndValidatePendingCopyPlan(ctx context.Context, q sqlQuerier, pendingKey, wantSHA string, expected pendingCopyPlan) (pendingCopyPlan, error) {
	raw, found, err := getMainConfigRaw(ctx, q, pendingKey)
	if err != nil {
		return pendingCopyPlan{}, fmt.Errorf("importer: read pending copy plan: %w", err)
	}
	trimmed := trimRFC8259Whitespace(raw)
	if !found || trimmed == "" || trimmed == "null" {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan missing or null for snapshot %s", ErrReconciliationFailed, wantSHA)
	}
	// R2-03 & R2-05 & R17-07: Require an explicit RFC 8259 JSON object containing ALL schema fields (reject {}, null, truncated JSON)!
	obj, objErr := decodeStrictJSONRawMap(raw, "pending_copy_plan")
	if objErr != nil {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan is not a valid JSON object", ErrReconciliationFailed)
	}
	for _, reqField := range []string{"version", "snapshot_sha256", "bot_ids", "managed_connectors", "group_attachments"} {
		v, ok := obj[reqField]
		if !ok || trimRFC8259Whitespace(string(v)) == "null" {
			return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan missing required field %q", ErrReconciliationFailed, reqField)
		}
	}
	var plan pendingCopyPlan
	if err := decodeStrictJSONValue(raw, "pending_copy_plan", &plan); err != nil {
		return pendingCopyPlan{}, fmt.Errorf("%w: decode pending copy plan: %v", ErrReconciliationFailed, err)
	}
	if plan.Version != 1 || plan.SnapshotSHA256 != wantSHA {
		return pendingCopyPlan{}, fmt.Errorf("%w: pending copy plan version/snapshot mismatch", ErrReconciliationFailed)
	}
	if !pendingCopyPlansMatch(plan, expected) {
		return pendingCopyPlan{}, fmt.Errorf("%w: persisted pending copy plan inventory diverges from legacy snapshot", ErrReconciliationFailed)
	}
	return plan, nil
}

func pendingCopyPlansMatch(a, b pendingCopyPlan) bool {
	if len(a.BotIDs) != len(b.BotIDs) || len(a.ManagedConnectors) != len(b.ManagedConnectors) || len(a.GroupAttachments) != len(b.GroupAttachments) {
		return false
	}
	ab := append([]string(nil), a.BotIDs...)
	bb := append([]string(nil), b.BotIDs...)
	sort.Strings(ab)
	sort.Strings(bb)
	for i := range ab {
		if ab[i] != bb[i] {
			return false
		}
	}
	ac := append([]managedConnectorRef(nil), a.ManagedConnectors...)
	bc := append([]managedConnectorRef(nil), b.ManagedConnectors...)
	sort.Slice(ac, func(i, j int) bool { return ac[i].ConnectorID < ac[j].ConnectorID })
	sort.Slice(bc, func(i, j int) bool { return bc[i].ConnectorID < bc[j].ConnectorID })
	for i := range ac {
		if ac[i] != bc[i] {
			return false
		}
	}
	aa := append([]pendingAttachmentRef(nil), a.GroupAttachments...)
	ba := append([]pendingAttachmentRef(nil), b.GroupAttachments...)
	sort.Slice(aa, func(i, j int) bool { return aa[i].AttachmentID < aa[j].AttachmentID })
	sort.Slice(ba, func(i, j int) bool { return ba[i].AttachmentID < ba[j].AttachmentID })
	for i := range aa {
		if aa[i] != ba[i] {
			return false
		}
	}
	return true
}

func timestampInstantsEqual(a, b string) bool {
	if a == b {
		return true
	}
	ta, errA := parseNormalizedTimestampInstant(a)
	if errA != nil {
		return false
	}
	tb, errB := parseNormalizedTimestampInstant(b)
	if errB != nil {
		return false
	}
	return ta.Equal(tb)
}

type sqlQuerier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func inspectTargetDBList(ctx context.Context, q sqlQuerier, role string) (string, error) {
	rows, err := q.QueryContext(ctx, `PRAGMA database_list;`)
	if err != nil {
		return "", fmt.Errorf("importer: inspect %s database_list: %w", role, err)
	}
	defer rows.Close()

	mainCount := 0
	mainPath := ""
	for rows.Next() {
		var seq int
		var name, file string
		if err := rows.Scan(&seq, &name, &file); err != nil {
			return "", fmt.Errorf("importer: scan %s database_list: %w", role, err)
		}
		if name == "main" {
			mainCount++
			// R8-01: Preserve exact filesystem path bytes (NEVER TrimSpace!).
			mainPath = file
			continue
		}
		if name == "temp" {
			continue
		}
		// R8-03: Reject any attached database other than main/temp so an attached DB can
		// never satisfy ownership queries or receive unqualified writes.
		return "", fmt.Errorf("%w: target %s has unexpected attached database %q", ErrInvalidOptions, role, name)
	}
	if err := rows.Err(); err != nil {
		return "", fmt.Errorf("importer: iterate %s database_list: %w", role, err)
	}
	// R8-03: Require exactly one main database entry (fail closed if missing or duplicated).
	if mainCount != 1 {
		return "", fmt.Errorf("%w: target %s database_list reported %d main entries (expected 1)", ErrInvalidOptions, role, mainCount)
	}
	return mainPath, nil
}

func verifyMainOwnershipOnQuerier(ctx context.Context, q sqlQuerier, role string) error {
	var family string
	// R8-03: Strictly schema-qualify main.host_schema_meta so attached DBs can never satisfy ownership.
	if err := q.QueryRowContext(ctx, `SELECT value FROM main.host_schema_meta WHERE key = 'schema_family'`).Scan(&family); err != nil || family != sqlite.SchemaFamilyValue {
		return fmt.Errorf("%w: target %s database is not owned by %s", ErrInvalidOptions, role, sqlite.SchemaFamilyValue)
	}
	return nil
}

func sameTargetMainDB(writer, reader *sql.DB, writerPath, readerPath string) (bool, error) {
	if writerPath == "" && readerPath == "" {
		return writer == reader, nil
	}
	if writerPath == "" || readerPath == "" {
		return false, nil
	}
	canonW, err := canonicalizeMaybeNonExistentPath(writerPath)
	if err != nil {
		return false, fmt.Errorf("importer: resolve target writer path: %w", err)
	}
	canonR, err := canonicalizeMaybeNonExistentPath(readerPath)
	if err != nil {
		return false, fmt.Errorf("importer: resolve target reader path: %w", err)
	}
	if canonW == canonR {
		return true, nil
	}
	if infoW, errW := os.Stat(canonW); errW == nil {
		if infoR, errR := os.Stat(canonR); errR == nil && os.SameFile(infoW, infoR) {
			return true, nil
		}
	}
	return false, nil
}

func inspectPoolConnectionsUnlocked(ctx context.Context, pool *sql.DB, role string, retainFirst bool) (*sql.Conn, string, error) {
	stats := pool.Stats()
	count := stats.Idle
	if count < 1 {
		count = 1
	}
	if stats.MaxOpenConnections > 0 {
		avail := stats.MaxOpenConnections - stats.InUse
		if avail > 0 && count > avail {
			count = avail
		}
	}
	conns := make([]*sql.Conn, 0, count)
	cleanupAll := true
	defer func() {
		for i, c := range conns {
			if !cleanupAll && retainFirst && i == 0 {
				continue
			}
			_ = c.Close()
		}
	}()

	var firstPath string
	for i := 0; i < count; i++ {
		c, err := pool.Conn(ctx)
		if err != nil {
			return nil, "", fmt.Errorf("importer: acquire %s conn[%d]: %w", role, i, err)
		}
		conns = append(conns, c)
		p, err := inspectTargetDBList(ctx, c, role)
		if err != nil {
			return nil, "", err
		}
		if i == 0 {
			firstPath = p
		} else if p != firstPath {
			return nil, "", fmt.Errorf("%w: target %s pool connections disagree on main database (%q vs %q)", ErrInvalidOptions, role, firstPath, p)
		}
		if err := verifyMainOwnershipOnQuerier(ctx, c, role); err != nil {
			return nil, "", err
		}
	}
	// R9-03: Private in-memory databases (file == "") MUST enforce MaxOpenConns(1) so
	// distinct connections in the pool cannot split into separate empty databases!
	postStats := pool.Stats()
	if firstPath == "" && (postStats.MaxOpenConnections != 1 || postStats.OpenConnections > 1) {
		return nil, "", fmt.Errorf("%w: target %s in-memory pool must enforce MaxOpenConns(1) (got max=%d open=%d)", ErrInvalidOptions, role, postStats.MaxOpenConnections, postStats.OpenConnections)
	}
	var retained *sql.Conn
	if retainFirst && len(conns) > 0 {
		retained = conns[0]
		cleanupAll = false
	}
	return retained, firstPath, nil
}

// pinAndVerifyTarget acquires per-pool serialization locks for ALL participating pools
// (writer and reader) in a single deterministic global order via sqlite.WithPoolInspectLocks
// BEFORE retaining any connection, inspecting and releasing reader BEFORE retaining writerConn
// so crossed 1-connection pool wrappers (A,B) vs (B,A) NEVER AB-BA deadlock (R10-02, R11-03).
func pinAndVerifyTarget(ctx context.Context, target *sqlite.DB, absLegacyDB string) (*sql.Conn, string, error) {
	if target.Writer() == nil || target.Reader() == nil {
		return nil, "", fmt.Errorf("%w: target database requires both writer and reader handles", ErrInvalidOptions)
	}

	var writerConn *sql.Conn
	var writerMainPath, readerMainPath string
	err := sqlite.WithPoolInspectLocks(ctx, []*sql.DB{target.Writer(), target.Reader()}, func() error {
		var iErr error
		// R11-03: Inspect and fully release reader BEFORE retaining writerConn so no goroutine
		// ever holds a connection on one pool while waiting on another pool's connection!
		if target.Reader() != target.Writer() {
			_, readerMainPath, iErr = inspectPoolConnectionsUnlocked(ctx, target.Reader(), "reader", false)
			if iErr != nil {
				return iErr
			}
		}
		writerConn, writerMainPath, iErr = inspectPoolConnectionsUnlocked(ctx, target.Writer(), "writer", true)
		if iErr != nil {
			return iErr
		}
		if target.Reader() == target.Writer() {
			readerMainPath = writerMainPath
		}
		return nil
	})
	if err != nil {
		if writerConn != nil {
			_ = writerConn.Close()
		}
		return nil, "", err
	}
	releaseOnErr := true
	defer func() {
		if releaseOnErr && writerConn != nil {
			_ = writerConn.Close()
		}
	}()

	if writerMainPath == "" && target.Writer() != target.Reader() {
		return nil, "", fmt.Errorf("%w: target in-memory pool must enforce a single shared MaxOpenConns(1) handle", ErrInvalidOptions)
	}

	same, err := sameTargetMainDB(target.Writer(), target.Reader(), writerMainPath, readerMainPath)
	if err != nil {
		return nil, "", err
	}
	if !same {
		return nil, "", fmt.Errorf("%w: target reader and writer handles do not reference the same main database", ErrInvalidOptions)
	}
	if writerMainPath != "" {
		// R7-01 & R8-01: ALWAYS run CheckDistinctDatabasePaths FIRST on EVERY non-empty
		// physical main path (preserving exact path bytes, even for ":memory:" or trailing spaces)!
		if err := CheckDistinctDatabasePaths(absLegacyDB, writerMainPath); err != nil {
			return nil, "", err
		}
		// R7-02 & R8-04 & R9-04: Reuse the exact shared classifier from internal/storage/sqlite
		// so memory-like target paths can never derive targetDataDir or bypass path policy.
		if sqlite.IsUnsupportedDatabasePath(writerMainPath) {
			return nil, "", fmt.Errorf("%w: target database path %q is an unsupported memory-like path", ErrInvalidOptions, writerMainPath)
		}
	}
	releaseOnErr = false
	return writerConn, writerMainPath, nil
}

type retentionPolicy struct {
	enabled bool
	days    int
	cutoff  time.Time
}

type expectedRow struct {
	table    string
	columns  []string
	whereSQL string
	whereArg []any
	hash     [32]byte
}

// tableDigest maintains an O(1)-memory order-independent cryptographic digest of all rows
// in a single target table (count + 256-bit XOR + 256-bit modular sum of per-row SHA-256).
// Combining XOR with 256-bit modular addition prevents duplicate-row self-cancellation (P0-2c).
type tableDigest struct {
	columns   []string
	whereAll  string
	count     int64
	xorDigest [32]byte
	sumDigest [4]uint64
}

func (d *tableDigest) addHash(sum [32]byte) {
	d.count++
	for i := 0; i < 32; i++ {
		d.xorDigest[i] ^= sum[i]
	}
	for i := 0; i < 4; i++ {
		d.sumDigest[i] += binary.LittleEndian.Uint64(sum[i*8 : (i+1)*8])
	}
}

func (d *tableDigest) subHash(sum [32]byte) {
	d.count--
	for i := 0; i < 32; i++ {
		d.xorDigest[i] ^= sum[i]
	}
	for i := 0; i < 4; i++ {
		d.sumDigest[i] -= binary.LittleEndian.Uint64(sum[i*8 : (i+1)*8])
	}
}

func combineTableDigests(a, b *tableDigest) tableDigest {
	var out tableDigest
	if a != nil {
		out = *a
	}
	if b != nil {
		if len(out.columns) == 0 {
			out.columns = b.columns
			out.whereAll = b.whereAll
		}
		out.count += b.count
		for i := 0; i < 32; i++ {
			out.xorDigest[i] ^= b.xorDigest[i]
		}
		for i := 0; i < 4; i++ {
			out.sumDigest[i] += b.sumDigest[i]
		}
	}
	return out
}

const configReconcileWhere = `key NOT LIKE 'import.legacy_07x.%' AND key != 'search.backfill_complete'`

type tableScanSpec struct {
	table    string
	columns  []string
	whereAll string
}

var domainTableScanSpecs = []tableScanSpec{
	{table: "config", columns: []string{"key", "value"}, whereAll: configReconcileWhere},
	{table: "workspaces", columns: []string{"id", "name", "path", "sort_order", "hidden", "pinned", "created_at", "updated_at"}},
	{table: "agents", columns: []string{"id", "name", "plugin_id", "executor", "enabled", "home_mode", "home_path", "runtime_json", "config_json", "sort_order", "created_at", "updated_at"}},
	{table: "mcp_servers", columns: []string{"id", "name", "transport", "command", "args_json", "url", "env_keys_json", "enabled", "created_at", "updated_at"}},
	{table: "official_quota_snapshots", columns: []string{"agent_id", "status", "auth_revision", "error_code", "windows_json", "balances_json", "observed_at", "updated_at"}},
	{table: "tasks", columns: []string{"id", "name", "description", "status", "pinned", "sort_order", "created_at", "updated_at"}},
	{table: "sessions", columns: []string{
		"id", "workspace_id", "task_id", "agent_id", "executor", "name", "status", "session_type",
		"approval_mode", "model", "thinking_effort", "service_tier", "native_session_id",
		"worktree_path", "worktree_branch", "base_branch", "worktree_outcome", "summary", "completed_at",
		"proxy_binding_json", "runtime_profile_json", "fork_origin_json", "session_config_json",
		"turn_config_json", "active_channel", "pinned", "pinned_at", "archived", "hidden", "unread",
		"quiet_for_owner", "later", "later_at", "remind_at", "sort_order", "revision",
		"created_by_actor_kind", "created_by_actor_id", "created_at", "updated_at",
	}},
	{table: "turns", columns: []string{"id", "session_id", "turn_number", "source_turn_id", "status", "stop_reason", "input_json", "config_json", "error_json", "started_at", "completed_at", "created_at"}},
	{table: "events", columns: []string{"id", "session_id", "turn_id", "call_id", "type", "data", "sequence", "created_at"}},
	{table: "event_artifacts", columns: []string{"id", "mime_type", "format", "encoding", "byte_length", "stored_size", "chunk_count", "created_at"}},
	{table: "event_artifact_links", columns: []string{"event_id", "artifact_id", "path"}},
	{table: "queue_entries", columns: []string{"id", "session_id", "position", "text", "items_json", "context_items_json", "composer_document_json", "translation_id", "created_at", "updated_at"}},
	{table: "proxy_interactions", columns: []string{"id", "session_id", "turn_id", "category", "description", "subject_json", "status", "decision", "answers_json", "resolved_at", "revision", "created_at"}},
	{table: "schedules", columns: []string{"id", "control_session_id", "target_kind", "target_id", "name", "prompt", "trigger_json", "timezone", "misfire_policy", "status", "revision", "next_run_at", "last_run_at", "created_at", "updated_at"}},
	{table: "schedule_runs", columns: []string{"id", "schedule_id", "status", "scheduled_for", "started_at", "finished_at", "delivery_id", "error", "created_at"}},
	{table: "schedule_confirmations", columns: []string{"id", "schedule_id", "control_session_id", "payload_json", "status", "decision", "resolved_at", "expires_at", "created_at"}},
	{table: "pa_bots", columns: []string{"id", "name", "agent_id", "session_id", "look_json", "instructions", "paused", "allow_external_channels", "im_member_id", "deleted_at", "created_at", "updated_at"}},
	{table: "pa_jobs", columns: []string{"id", "bot_id", "title", "goal", "status", "outcome", "summary", "created_at", "updated_at"}},
	{table: "pa_assignments", columns: []string{"id", "bot_id", "job_id", "session_id", "title", "spec", "status", "created_at", "updated_at"}},
	{table: "pa_asks", columns: []string{"id", "bot_id", "job_id", "session_id", "interaction_id", "question", "options_json", "status", "answer", "created_at", "answered_at"}},
	{table: "pa_events", columns: []string{"id", "bot_id", "job_id", "kind", "turn_source", "payload_json", "created_at"}},
	{table: "pa_connectors", columns: []string{"id", "bot_id", "name", "description", "wake", "token_hash", "credential_version", "revoked_at", "created_at", "updated_at"}},
	{table: "pa_connector_audit", columns: []string{"id", "connector_id", "bot_id", "event_id", "payload_hash", "status", "created_at"}},
	{table: "im_members", columns: []string{"id", "locality", "remote_id", "kind", "status", "handle", "display_name", "host_label", "is_local", "local_bot_id", "sync_state", "created_at", "updated_at"}},
	{table: "im_conversations", columns: []string{"id", "remote_id", "kind", "name", "topic", "dm_key", "sync_state", "created_at", "updated_at"}},
	{table: "im_conversation_members", columns: []string{"conversation_id", "member_id", "role", "joined_at"}},
	{table: "im_messages", columns: []string{"id", "remote_id", "conversation_id", "sender_member_id", "root_id", "client_msg_id", "body", "mentions_json", "reactions_json", "sync_state", "edited_at", "created_at"}},
	{table: "im_read_cursors", columns: []string{"conversation_id", "member_id", "last_read_message_id", "last_read_at", "updated_at"}},
	{table: "translations", columns: []string{"id", "scope_kind", "scope_id", "request_id", "purpose", "source_id", "source_text", "translated_text", "target_language", "agent_id", "model", "created_at"}},
	{table: "inbox_items", columns: []string{"id", "source_kind", "status", "generation", "revision", "unread", "read_at", "read_generation", "title", "summary", "target_json", "display_json", "actions_json", "skipped_version", "legacy_payload_json", "created_at", "updated_at", "closed_at"}},
}

// encodeCompositeKey encodes a tuple of strings as a canonical JSON array (e.g. `["ep","owner","owner.y"]`),
// which is 100% injective across all UTF-8 strings including dots, colons, slashes, quotes, spaces, and empty strings (R14-05).
func encodeCompositeKey(parts ...string) string {
	raw, err := json.Marshal(parts)
	if err != nil {
		panic(fmt.Sprintf("importer: encodeCompositeKey: %v", err))
	}
	return string(raw)
}

type smallKeyEntry struct {
	hash     [32]byte
	inDigest bool
}

const pointVerifyBatchLimit = 512

type reconcileExpectations struct {
	verifyOnly        bool
	verifyQuery       sqlQuerier // optional querier used for bounded-memory batch flushing of verifyPointRows (P1-03, P1-04)
	verifyCtx         context.Context
	extraRowTables    map[string]bool // tables where committed target has extra rows during ForceReverify (P1-03)
	digests           map[string]*tableDigest
	preDigests        map[string]*tableDigest
	chunkDigest       tableDigest
	preChunkDigest    tableDigest
	eventPayloadBytes int64
	smallKeyHashes    map[string]map[string]smallKeyEntry
	verifyPointRows   []expectedRow
	seenMetaKeys      map[string]bool
	sourceCounts      map[string]int
	accountedCounts   map[string]int
	conflictErr       error // R2-04: fail closed if two registrations contradict each other!
}

func newReconcileExpectations(verifyOnly bool) *reconcileExpectations {
	return &reconcileExpectations{
		verifyOnly:      verifyOnly,
		digests:         make(map[string]*tableDigest),
		preDigests:      make(map[string]*tableDigest),
		smallKeyHashes:  make(map[string]map[string]smallKeyEntry),
		seenMetaKeys:    make(map[string]bool),
		sourceCounts:    make(map[string]int),
		accountedCounts: make(map[string]int),
	}
}

func (e *reconcileExpectations) bindPointVerifyBatcher(ctx context.Context, q sqlQuerier) {
	if e != nil {
		e.verifyCtx = ctx
		e.verifyQuery = q
	}
}

func (e *reconcileExpectations) queuePointVerify(row expectedRow) {
	if e == nil {
		return
	}
	e.verifyPointRows = append(e.verifyPointRows, row)
	// P1-04: Flush point checks in bounded batches of 512 so re-imports never buffer unbounded rows in RAM!
	// Skip flushing config rows early because settings.json may still overwrite a SQL config key later in the tx.
	if e.verifyQuery != nil && e.verifyCtx != nil && len(e.verifyPointRows) >= pointVerifyBatchLimit && row.table != "config" {
		if err := e.flushNonConfigPointRows(e.verifyCtx, e.verifyQuery); err != nil && e.conflictErr == nil {
			e.conflictErr = err
		}
	}
}

func (e *reconcileExpectations) flushNonConfigPointRows(ctx context.Context, q sqlQuerier) error {
	if e == nil || len(e.verifyPointRows) == 0 {
		return nil
	}
	var kept []expectedRow
	for _, want := range e.verifyPointRows {
		if want.table == "config" {
			kept = append(kept, want)
			continue
		}
		if err := verifySingleExpectedRow(ctx, q, want); err != nil {
			return err
		}
	}
	e.verifyPointRows = kept
	return nil
}

func verifySingleExpectedRow(ctx context.Context, q sqlQuerier, want expectedRow) error {
	if want.table == "event_artifact_chunks" {
		var blob []byte
		if err := q.QueryRowContext(ctx, `SELECT data FROM main.event_artifact_chunks WHERE artifact_id = ? AND chunk_index = ?`, want.whereArg...).Scan(&blob); err != nil {
			return fmt.Errorf("%w: artifact chunk (%v) missing in target: %v", ErrReconciliationFailed, want.whereArg, err)
		}
		artID, _ := want.whereArg[0].(string)
		chunkIdx, _ := want.whereArg[1].(int)
		if chunkTupleHashBytes(artID, chunkIdx, blob) != want.hash {
			return fmt.Errorf("%w: artifact chunk (%v) target content diverges from source", ErrReconciliationFailed, want.whereArg)
		}
		return nil
	}
	querySQL := fmt.Sprintf("SELECT %s FROM main.%s WHERE %s", strings.Join(want.columns, ", "), want.table, want.whereSQL)
	rawVals := make([]any, len(want.columns))
	dest := make([]any, len(want.columns))
	for i := range rawVals {
		dest[i] = &rawVals[i]
	}
	if err := q.QueryRowContext(ctx, querySQL, want.whereArg...).Scan(dest...); err != nil {
		return fmt.Errorf("%w: %s row (%v) missing in target: %v", ErrReconciliationFailed, want.table, want.whereArg, err)
	}
	if canonicalTupleHashBytes(rawVals...) != want.hash {
		return fmt.Errorf("%w: %s row (%v) target content diverges from source", ErrReconciliationFailed, want.table, want.whereArg)
	}
	return nil
}

func isSmallMultiSourceTable(table string) bool {
	switch table {
	case "official_quota_snapshots", "agents", "im_members", "im_conversations", "im_conversation_members", "im_read_cursors":
		return true
	default:
		return false
	}
}

func (e *reconcileExpectations) tableDigestFor(table string, columns []string) *tableDigest {
	d, ok := e.digests[table]
	if !ok {
		whereAll := ""
		if table == "config" {
			whereAll = configReconcileWhere
		}
		d = &tableDigest{columns: columns, whereAll: whereAll}
		e.digests[table] = d
	}
	return d
}

// snapshotPreExisting captures O(1)-memory digests of any tables that already contain rows
// before projection starts. On a fresh 0.8.0 DB, every table returns ErrNoRows on LIMIT 1
// in microseconds and preDigests remains empty (P0-2c).
func (e *reconcileExpectations) snapshotPreExisting(ctx context.Context, q sqlQuerier) error {
	if e == nil || e.verifyOnly {
		return nil
	}
	for _, spec := range domainTableScanSpecs {
		checkSQL := fmt.Sprintf("SELECT 1 FROM main.%s LIMIT 1", spec.table)
		if spec.whereAll != "" {
			checkSQL = fmt.Sprintf("SELECT 1 FROM main.%s WHERE %s LIMIT 1", spec.table, spec.whereAll)
		}
		var one int
		if err := q.QueryRowContext(ctx, checkSQL).Scan(&one); errors.Is(err, sql.ErrNoRows) {
			continue
		} else if err != nil {
			return fmt.Errorf("importer: probe pre-existing %s: %w", spec.table, err)
		}
		d, err := scanTableDigest(ctx, q, spec.table, spec.columns, spec.whereAll, nil)
		if err != nil {
			return err
		}
		e.preDigests[spec.table] = d
	}
	var chunkOne int
	if err := q.QueryRowContext(ctx, `SELECT 1 FROM main.event_artifact_chunks LIMIT 1`).Scan(&chunkOne); err == nil {
		cd, _, err := scanArtifactChunkDigest(ctx, q, nil)
		if err != nil {
			return err
		}
		e.preChunkDigest = cd
	} else if !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("importer: probe pre-existing event_artifact_chunks: %w", err)
	}
	return nil
}

func scanTableDigest(ctx context.Context, q sqlQuerier, table string, columns []string, whereAll string, hb *progressHeartbeat) (*tableDigest, error) {
	querySQL := fmt.Sprintf("SELECT %s FROM main.%s", strings.Join(columns, ", "), table)
	if whereAll != "" {
		querySQL += " WHERE " + whereAll
	}
	rows, err := q.QueryContext(ctx, querySQL)
	if err != nil {
		return nil, fmt.Errorf("importer: scan %s for reconciliation: %w", table, err)
	}
	defer rows.Close()

	d := &tableDigest{columns: columns, whereAll: whereAll}
	rawVals := make([]any, len(columns))
	dest := make([]any, len(columns))
	for i := range rawVals {
		dest[i] = &rawVals[i]
	}
	scanned := 0
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("importer: scan %s row: %w", table, err)
		}
		d.addHash(canonicalTupleHashBytes(rawVals...))
		scanned++
		if hb != nil && scanned%2000 == 0 {
			hb.maybeEmit("verifying", func() string {
				return fmt.Sprintf("reconciling %s (%d rows scanned)", table, scanned)
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("importer: iterate %s rows: %w", table, err)
	}
	return d, nil
}

func scanArtifactChunkDigest(ctx context.Context, q sqlQuerier, hb *progressHeartbeat) (tableDigest, int64, error) {
	rows, err := q.QueryContext(ctx, `SELECT artifact_id, chunk_index, data FROM main.event_artifact_chunks`)
	if err != nil {
		return tableDigest{}, 0, fmt.Errorf("importer: scan event_artifact_chunks for reconciliation: %w", err)
	}
	defer rows.Close()

	var d tableDigest
	var totalBytes int64
	scanned := 0
	for rows.Next() {
		var artID string
		var chunkIdx int
		var blob []byte
		if err := rows.Scan(&artID, &chunkIdx, &blob); err != nil {
			return tableDigest{}, 0, fmt.Errorf("importer: scan event_artifact_chunks row: %w", err)
		}
		totalBytes += int64(len(blob))
		d.addHash(chunkTupleHashBytes(artID, chunkIdx, blob))
		scanned++
		if hb != nil && scanned%500 == 0 {
			hb.maybeEmit("verifying", func() string {
				return fmt.Sprintf("reconciling artifact chunks (%d chunks, %d MiB)", scanned, totalBytes/(1024*1024))
			})
		}
	}
	if err := rows.Err(); err != nil {
		return tableDigest{}, 0, fmt.Errorf("importer: iterate event_artifact_chunks: %w", err)
	}
	return d, totalBytes, nil
}

func chunkTupleHashBytes(artID string, chunkIdx int, blob []byte) [32]byte {
	blobSum := sha256.Sum256(blob)
	return canonicalTupleHashBytes(artID, chunkIdx, blobSum[:])
}

func (e *reconcileExpectations) recordSource(table string) {
	if e != nil {
		e.sourceCounts[table]++
	}
}

func (e *reconcileExpectations) addSourceCount(table string, n int) {
	if e != nil && n > 0 {
		e.sourceCounts[table] += n
	}
}

func (e *reconcileExpectations) recordAccounted(table string) {
	if e != nil {
		e.accountedCounts[table]++
	}
}

func (e *reconcileExpectations) addAccountedCount(table string, n int) {
	if e != nil && n > 0 {
		e.accountedCounts[table] += n
	}
}

func (e *reconcileExpectations) recordEventPayloadBytes(n int) {
	if e != nil {
		e.eventPayloadBytes += int64(n)
	}
}

func (e *reconcileExpectations) expectChunkInsert(artID string, chunkIdx int, blob []byte, inserted bool) {
	if e == nil {
		return
	}
	h := chunkTupleHashBytes(artID, chunkIdx, blob)
	if e.verifyOnly {
		if inserted && e.conflictErr == nil {
			e.conflictErr = fmt.Errorf("%w: artifact chunk %s:%d missing in committed target", ErrReconciliationFailed, artID, chunkIdx)
		}
		e.chunkDigest.addHash(h)
		if e.extraRowTables["event_artifact_chunks"] {
			e.queuePointVerify(expectedRow{
				table:    "event_artifact_chunks",
				columns:  []string{"artifact_id", "chunk_index", "data"},
				whereSQL: "artifact_id = ? AND chunk_index = ?",
				whereArg: []any{artID, chunkIdx},
				hash:     h,
			})
		}
		return
	}
	if inserted {
		e.chunkDigest.addHash(h)
		return
	}
	e.queuePointVerify(expectedRow{
		table:    "event_artifact_chunks",
		columns:  []string{"artifact_id", "chunk_index", "data"},
		whereSQL: "artifact_id = ? AND chunk_index = ?",
		whereArg: []any{artID, chunkIdx},
		hash:     h,
	})
}

func (e *reconcileExpectations) expectRowInsert(table string, columns []string, whereSQL string, whereArg []any, inserted bool, vals ...any) {
	if e == nil {
		return
	}
	h := canonicalTupleHashBytes(vals...)
	d := e.tableDigestFor(table, columns)

	trackSmallKey := isSmallMultiSourceTable(table)
	if table == "config" {
		if k, ok := whereArg[0].(string); ok && !strings.HasPrefix(k, legacyMetaPrefix) {
			trackSmallKey = true
		}
	}

	if trackSmallKey {
		km := e.smallKeyHashes[table]
		if km == nil {
			km = make(map[string]smallKeyEntry)
			e.smallKeyHashes[table] = km
		}
		dedupKey := whereSQL + "\x00" + canonicalTupleHash(whereArg...)
		if prevEntry, exists := km[dedupKey]; exists {
			if prevEntry.hash != h && e.conflictErr == nil {
				e.conflictErr = fmt.Errorf("%w: conflicting expectations registered for %s (%v)", ErrReconciliationFailed, table, whereArg)
			}
			return
		}
		if e.verifyOnly {
			if inserted && e.conflictErr == nil {
				e.conflictErr = fmt.Errorf("%w: %s row (%v) missing in committed target", ErrReconciliationFailed, table, whereArg)
			}
			km[dedupKey] = smallKeyEntry{hash: h, inDigest: true}
			d.addHash(h)
			if e.extraRowTables[table] {
				e.queuePointVerify(expectedRow{
					table:    table,
					columns:  columns,
					whereSQL: whereSQL,
					whereArg: whereArg,
					hash:     h,
				})
			}
			return
		}
		if inserted {
			km[dedupKey] = smallKeyEntry{hash: h, inDigest: true}
			d.addHash(h)
			return
		}
		km[dedupKey] = smallKeyEntry{hash: h, inDigest: false}
		e.queuePointVerify(expectedRow{
			table:    table,
			columns:  columns,
			whereSQL: whereSQL,
			whereArg: whereArg,
			hash:     h,
		})
		return
	}

	if e.verifyOnly {
		if inserted && e.conflictErr == nil {
			e.conflictErr = fmt.Errorf("%w: %s row (%v) missing in committed target", ErrReconciliationFailed, table, whereArg)
		}
		d.addHash(h)
		if e.extraRowTables[table] {
			e.queuePointVerify(expectedRow{
				table:    table,
				columns:  columns,
				whereSQL: whereSQL,
				whereArg: whereArg,
				hash:     h,
			})
		}
		return
	}
	if inserted {
		d.addHash(h)
		return
	}
	e.queuePointVerify(expectedRow{
		table:    table,
		columns:  columns,
		whereSQL: whereSQL,
		whereArg: whereArg,
		hash:     h,
	})
}

// expectRowFirstWins registers an intentional first-row summary projection (such as
// official_quota_snapshots ordered newest-first per agent_id while full per-scope rows live in legacy meta).
func (e *reconcileExpectations) expectRowFirstWins(table string, columns []string, whereSQL string, whereArg []any, inserted bool, vals ...any) {
	if e == nil {
		return
	}
	km := e.smallKeyHashes[table]
	if km == nil {
		km = make(map[string]smallKeyEntry)
		e.smallKeyHashes[table] = km
	}
	dedupKey := whereSQL + "\x00" + canonicalTupleHash(whereArg...)
	if _, exists := km[dedupKey]; exists {
		return
	}
	h := canonicalTupleHashBytes(vals...)
	d := e.tableDigestFor(table, columns)
	if e.verifyOnly {
		if inserted && e.conflictErr == nil {
			e.conflictErr = fmt.Errorf("%w: %s row (%v) missing in committed target", ErrReconciliationFailed, table, whereArg)
		}
		km[dedupKey] = smallKeyEntry{hash: h, inDigest: true}
		d.addHash(h)
		if e.extraRowTables[table] {
			e.queuePointVerify(expectedRow{
				table:    table,
				columns:  columns,
				whereSQL: whereSQL,
				whereArg: whereArg,
				hash:     h,
			})
		}
		return
	}
	if inserted {
		km[dedupKey] = smallKeyEntry{hash: h, inDigest: true}
		d.addHash(h)
		return
	}
	km[dedupKey] = smallKeyEntry{hash: h, inDigest: false}
	e.queuePointVerify(expectedRow{
		table:    table,
		columns:  columns,
		whereSQL: whereSQL,
		whereArg: whereArg,
		hash:     h,
	})
}

// expectConfigOverwrite updates the streaming config digest when settings.json overrides
// an existing SQL config or pre-existing target config key via ON CONFLICT DO UPDATE (R2-04).
func (e *reconcileExpectations) expectConfigOverwrite(key, encoded string, prevFound bool, prevVal string) {
	if e == nil {
		return
	}
	cols := []string{"key", "value"}
	d := e.tableDigestFor("config", cols)
	km := e.smallKeyHashes["config"]
	if km == nil {
		km = make(map[string]smallKeyEntry)
		e.smallKeyHashes["config"] = km
	}
	dedupKey := "key = ?\x00" + canonicalTupleHash(key)
	newHash := canonicalTupleHashBytes(key, encoded)

	if e.verifyOnly {
		if (!prevFound || prevVal != encoded) && e.conflictErr == nil {
			e.conflictErr = fmt.Errorf("%w: config key %q diverged in committed target", ErrReconciliationFailed, key)
		}
		if prevEntry, exists := km[dedupKey]; exists && prevEntry.inDigest {
			d.subHash(prevEntry.hash)
		}
		km[dedupKey] = smallKeyEntry{hash: newHash, inDigest: true}
		d.addHash(newHash)
		// P1-D: Drop any superseded SQL config point-check for this key before returning so
		// superset reverification does not reject settings.json-overridden config keys!
		filtered := e.verifyPointRows[:0]
		for _, pr := range e.verifyPointRows {
			if pr.table == "config" && len(pr.whereArg) == 1 && pr.whereArg[0] == key {
				continue
			}
			filtered = append(filtered, pr)
		}
		e.verifyPointRows = filtered
		if e.extraRowTables["config"] {
			e.queuePointVerify(expectedRow{
				table:    "config",
				columns:  cols,
				whereSQL: "key = ?",
				whereArg: []any{key},
				hash:     newHash,
			})
		}
		return
	}

	if prevEntry, exists := km[dedupKey]; exists {
		if prevEntry.inDigest {
			d.subHash(prevEntry.hash)
		} else if prevFound {
			if pre := e.preDigests["config"]; pre != nil {
				pre.subHash(canonicalTupleHashBytes(key, prevVal))
			}
		}
		d.addHash(newHash)
		km[dedupKey] = smallKeyEntry{hash: newHash, inDigest: true}
		// Drop any stale point-check for the overwritten key.
		filtered := e.verifyPointRows[:0]
		for _, pr := range e.verifyPointRows {
			if pr.table == "config" && len(pr.whereArg) == 1 && pr.whereArg[0] == key {
				continue
			}
			filtered = append(filtered, pr)
		}
		e.verifyPointRows = filtered
		return
	}

	// Not registered earlier in this import batch: if it existed in main.config before tx,
	// subtract its pre-existing hash so preDigest + digest equals the final table state.
	if prevFound {
		if pre := e.preDigests["config"]; pre != nil {
			pre.subHash(canonicalTupleHashBytes(key, prevVal))
		}
	}
	km[dedupKey] = smallKeyEntry{hash: newHash, inDigest: true}
	d.addHash(newHash)
}

func canonicalTupleHashBytes(vals ...any) [32]byte {
	h := sha256.New()
	for i, v := range vals {
		if i > 0 {
			_, _ = h.Write([]byte{'\x1f'})
		}
		writeCanonicalVal(h, v)
	}
	var out [32]byte
	h.Sum(out[:0])
	return out
}

func canonicalTupleHash(vals ...any) string {
	sum := canonicalTupleHashBytes(vals...)
	return hex.EncodeToString(sum[:])
}

func writeCanonicalVal(h interface{ Write([]byte) (int, error) }, v any) {
	switch x := v.(type) {
	case nil:
		_, _ = h.Write([]byte("N"))
	case sql.NullString:
		if !x.Valid {
			_, _ = h.Write([]byte("N"))
		} else {
			_, _ = fmt.Fprintf(h, "S:%d:%s", len(x.String), x.String)
		}
	case sql.NullInt64:
		if !x.Valid {
			_, _ = h.Write([]byte("N"))
		} else {
			_, _ = fmt.Fprintf(h, "I:%d", x.Int64)
		}
	case string:
		_, _ = fmt.Fprintf(h, "S:%d:%s", len(x), x)
	case []byte:
		_, _ = fmt.Fprintf(h, "S:%d:", len(x))
		_, _ = h.Write(x)
	case int:
		_, _ = fmt.Fprintf(h, "I:%d", int64(x))
	case int32:
		_, _ = fmt.Fprintf(h, "I:%d", int64(x))
	case int64:
		_, _ = fmt.Fprintf(h, "I:%d", x)
	case float64:
		_, _ = fmt.Fprintf(h, "F:%s", strconv.FormatFloat(x, 'g', -1, 64))
	case bool:
		if x {
			_, _ = h.Write([]byte("I:1"))
		} else {
			_, _ = h.Write([]byte("I:0"))
		}
	case time.Time:
		s := x.UTC().Format(time.RFC3339Nano)
		_, _ = fmt.Fprintf(h, "S:%d:%s", len(s), s)
	default:
		s := fmt.Sprint(x)
		_, _ = fmt.Fprintf(h, "S:%d:%s", len(s), s)
	}
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

type progressHeartbeat struct {
	emit     func(stage, detail string)
	interval time.Duration
	lastEmit time.Time
}

func newProgressHeartbeat(emit func(stage, detail string)) *progressHeartbeat {
	if emit == nil {
		return nil
	}
	return &progressHeartbeat{
		emit:     emit,
		interval: 2 * time.Second,
		lastEmit: time.Now(),
	}
}

func (h *progressHeartbeat) maybeEmit(stage string, detailFn func() string) {
	if h == nil || h.emit == nil {
		return
	}
	if time.Since(h.lastEmit) >= h.interval {
		h.lastEmit = time.Now()
		h.emit(stage, detailFn())
	}
}

func reconcileImportOnQuerier(
	ctx context.Context,
	q sqlQuerier,
	srcEvents, srcTraces, srcInteractions int,
	srcChunkBytes int64,
	expected *reconcileExpectations,
	report *ImportReport,
) error {
	return reconcileImportOnQuerierWithProgress(ctx, q, srcEvents, srcTraces, srcInteractions, srcChunkBytes, expected, nil, report)
}

func reconcileImportOnQuerierWithProgress(
	ctx context.Context,
	q sqlQuerier,
	srcEvents, srcTraces, srcInteractions int,
	srcChunkBytes int64,
	expected *reconcileExpectations,
	emitProgress func(stage, detail string),
	report *ImportReport,
) error {
	hb := newProgressHeartbeat(emitProgress)
	var tgtEvents, tgtTraces, tgtInteractions int
	var tgtChunkBytes int64
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM main.events`).Scan(&tgtEvents); err != nil {
		return err
	}
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM main.trace_events`).Scan(&tgtTraces); err != nil {
		return err
	}
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM main.proxy_interactions`).Scan(&tgtInteractions); err != nil {
		return err
	}
	if err := q.QueryRowContext(ctx, `SELECT COALESCE(SUM(LENGTH(data)), 0) FROM main.event_artifact_chunks`).Scan(&tgtChunkBytes); err != nil {
		return err
	}

	report.Reconciliation = ReconciliationSummary{
		SourceEvents:             srcEvents,
		TargetEvents:             tgtEvents,
		SourceTraces:             srcTraces,
		TargetTraces:             tgtTraces,
		SourceInteractions:       srcInteractions,
		TargetInteractions:       tgtInteractions,
		SourceArtifactChunkBytes: srcChunkBytes,
		TargetArtifactChunkBytes: tgtChunkBytes,
	}

	if report.Skipped > 0 {
		return fmt.Errorf("%w: %d legacy source rows were skipped; lossless verification requires 0 skipped rows", ErrReconciliationFailed, report.Skipped)
	}

	if tgtEvents < srcEvents || tgtTraces < srcTraces || tgtInteractions < srcInteractions || tgtChunkBytes < srcChunkBytes {
		return fmt.Errorf("%w: events=%d/%d traces=%d/%d interactions=%d/%d chunk_bytes=%d/%d",
			ErrReconciliationFailed,
			tgtEvents, srcEvents,
			tgtTraces, srcTraces,
			tgtInteractions, srcInteractions,
			tgtChunkBytes, srcChunkBytes)
	}

	// P0-2c: Verify streaming per-table counts, payload byte totals, and order-independent
	// SHA-256 XOR+sum digests in O(1) memory per table (zero per-row RAM accumulation!).
	if expected != nil {
		if expected.conflictErr != nil {
			return expected.conflictErr
		}
		for tbl, srcN := range expected.sourceCounts {
			accN := expected.accountedCounts[tbl]
			if accN != srcN {
				return fmt.Errorf("%w: source table %s count mismatch (accounted=%d source=%d)", ErrReconciliationFailed, tbl, accN, srcN)
			}
		}

		if expected.eventPayloadBytes > 0 {
			var tgtEventBytes int64
			if err := q.QueryRowContext(ctx, `SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) FROM main.events`).Scan(&tgtEventBytes); err != nil {
				return err
			}
			if tgtEventBytes < expected.eventPayloadBytes {
				return fmt.Errorf("%w: events payload bytes mismatch (target=%d expected>=%d)", ErrReconciliationFailed, tgtEventBytes, expected.eventPayloadBytes)
			}
		}

		// Point-verify any remaining colliding RowsAffected()==0 rows (0 entries on fresh target DBs).
		for _, want := range expected.verifyPointRows {
			if err := verifySingleExpectedRow(ctx, q, want); err != nil {
				return err
			}
		}

		// Single streaming sequential scan per touched table in O(1) memory.
		checkedTables := make(map[string]bool)
		var tableNames []string
		for tbl := range expected.digests {
			if !checkedTables[tbl] {
				checkedTables[tbl] = true
				tableNames = append(tableNames, tbl)
			}
		}
		for tbl := range expected.preDigests {
			if !checkedTables[tbl] {
				checkedTables[tbl] = true
				tableNames = append(tableNames, tbl)
			}
		}
		sort.Strings(tableNames)

		for _, tbl := range tableNames {
			want := combineTableDigests(expected.preDigests[tbl], expected.digests[tbl])
			if len(want.columns) == 0 {
				continue
			}
			actual, err := scanTableDigest(ctx, q, tbl, want.columns, want.whereAll, hb)
			if err != nil {
				return err
			}
			if expected.verifyOnly {
				if actual.count < want.count {
					return fmt.Errorf("%w: %s committed row count %d < expected %d", ErrReconciliationFailed, tbl, actual.count, want.count)
				}
				if actual.count == want.count && (actual.xorDigest != want.xorDigest || actual.sumDigest != want.sumDigest) {
					return fmt.Errorf("%w: %s committed table digest diverges from legacy source", ErrReconciliationFailed, tbl)
				}
			} else {
				if actual.count != want.count || actual.xorDigest != want.xorDigest || actual.sumDigest != want.sumDigest {
					return fmt.Errorf("%w: %s streaming digest mismatch (actual_count=%d want_count=%d)", ErrReconciliationFailed, tbl, actual.count, want.count)
				}
			}
		}

		// Single streaming sequential scan of event_artifact_chunks in O(1) memory.
		wantChunks := combineTableDigests(&expected.preChunkDigest, &expected.chunkDigest)
		if wantChunks.count > 0 {
			actualChunks, actualBytes, err := scanArtifactChunkDigest(ctx, q, hb)
			if err != nil {
				return err
			}
			if expected.verifyOnly {
				if actualChunks.count < wantChunks.count || actualBytes < srcChunkBytes {
					return fmt.Errorf("%w: event_artifact_chunks committed count/bytes (%d/%d) < expected (%d/%d)", ErrReconciliationFailed, actualChunks.count, actualBytes, wantChunks.count, srcChunkBytes)
				}
				if actualChunks.count == wantChunks.count && (actualChunks.xorDigest != wantChunks.xorDigest || actualChunks.sumDigest != wantChunks.sumDigest) {
					return fmt.Errorf("%w: event_artifact_chunks committed digest diverges from legacy source", ErrReconciliationFailed)
				}
			} else {
				if actualChunks.count != wantChunks.count || actualChunks.xorDigest != wantChunks.xorDigest || actualChunks.sumDigest != wantChunks.sumDigest {
					return fmt.Errorf("%w: event_artifact_chunks streaming digest mismatch (actual_count=%d want_count=%d)", ErrReconciliationFailed, actualChunks.count, wantChunks.count)
				}
			}
		}
	}

	// P0-2c: Verify PRAGMA foreign_key_check (0 rows) and PRAGMA quick_check ('ok') on target DB.
	fkRows, err := q.QueryContext(ctx, `PRAGMA main.foreign_key_check;`)
	if err != nil {
		return fmt.Errorf("%w: foreign_key_check query failed: %v", ErrReconciliationFailed, err)
	}
	fkViolations := 0
	var firstFKTable string
	for fkRows.Next() {
		var tbl, parent string
		var rowid, fkid sql.NullInt64
		if scanErr := fkRows.Scan(&tbl, &rowid, &parent, &fkid); scanErr == nil && firstFKTable == "" {
			firstFKTable = fmt.Sprintf("%s->%s(rowid=%v)", tbl, parent, rowid.Int64)
		}
		fkViolations++
	}
	fkIterErr := fkRows.Err()
	_ = fkRows.Close()
	if fkIterErr != nil {
		return fmt.Errorf("%w: iterate foreign_key_check: %v", ErrReconciliationFailed, fkIterErr)
	}
	if fkViolations > 0 {
		return fmt.Errorf("%w: PRAGMA foreign_key_check reported %d violation(s), first=%s", ErrReconciliationFailed, fkViolations, firstFKTable)
	}

	var quickCheck string
	if err := q.QueryRowContext(ctx, `PRAGMA main.quick_check(1);`).Scan(&quickCheck); err != nil {
		return fmt.Errorf("%w: quick_check query failed: %v", ErrReconciliationFailed, err)
	}
	if strings.ToLower(strings.TrimSpace(quickCheck)) != "ok" {
		return fmt.Errorf("%w: PRAGMA quick_check failed: %q", ErrReconciliationFailed, quickCheck)
	}

	// R2-02 & R2-03: Mark DB reconciliation verified ONLY; final report.Reconciliation.Verified
	// is set strictly AFTER all required filesystem copies/validations succeed!
	report.Reconciliation.DBVerified = true
	return nil
}

// isReservedInternalConfigKey returns true for host/importer internal namespaces in main.config
// that legacy settings.json or SQL config tables must NEVER inject or collide with (R15-08).
func isReservedInternalConfigKey(key string) bool {
	return key == "search.backfill_complete" ||
		strings.HasPrefix(key, "import.") ||
		strings.HasPrefix(key, "search.")
}

// rowHasPresentValue checks whether any key in keys is present and non-NULL in row r
// (preserving empty and whitespace-only strings as present values so strict JSON validators
// reject whitespace-only non-NULL columns instead of silently treating them as absent, R16-05).
func rowHasPresentValue(r map[string]any, keys ...string) (string, bool) {
	for _, k := range keys {
		v, ok := r[k]
		if !ok || v == nil {
			continue
		}
		return rowString(map[string]any{k: v}, k), true
	}
	return "", false
}

// trimRFC8259Whitespace trims ONLY RFC 8259 JSON whitespace (' ', '\t', '\r', '\n'),
// intentionally rejecting non-JSON Unicode whitespace such as \u00a0, \u200b, or BOM (R17-07).
func trimRFC8259Whitespace(s string) string {
	start := 0
	for start < len(s) && (s[start] == ' ' || s[start] == '\t' || s[start] == '\r' || s[start] == '\n') {
		start++
	}
	end := len(s)
	for end > start && (s[end-1] == ' ' || s[end-1] == '\t' || s[end-1] == '\r' || s[end-1] == '\n') {
		end--
	}
	return s[start:end]
}

// decodeStrictJSONValue decodes a single JSON value directly from original bytes with
// Decoder.UseNumber() (preserving exact 64-bit / arbitrary-precision integers, R17-05) and
// strict RFC 8259 whitespace only (rejecting Unicode whitespace like \u00a0 and trailing tokens, R17-07).
func decodeStrictJSONValue(raw, ctxLabel string, dst any) error {
	if trimRFC8259Whitespace(raw) == "" {
		return fmt.Errorf("%w: %s must be valid JSON, got empty/whitespace", ErrInvalidLegacyData, ctxLabel)
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("%w: %s is not valid JSON: %v", ErrInvalidLegacyData, ctxLabel, err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return fmt.Errorf("%w: %s has trailing JSON data or invalid whitespace", ErrInvalidLegacyData, ctxLabel)
	}
	return nil
}

// decodeStrictJSONRawMap strictly decodes a single JSON object into map[string]json.RawMessage
// directly from original bytes (RFC 8259 whitespace only, rejecting null/arrays/trailing data, R17-07).
func decodeStrictJSONRawMap(raw, ctxLabel string) (map[string]json.RawMessage, error) {
	var obj map[string]json.RawMessage
	if err := decodeStrictJSONValue(raw, ctxLabel, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return nil, fmt.Errorf("%w: %s must be a JSON object, got null", ErrInvalidLegacyData, ctxLabel)
	}
	return obj, nil
}

// decodeStrictJSONObject strictly decodes a single JSON object with Decoder.UseNumber() directly from
// original bytes, rejecting empty/whitespace-only input, non-JSON Unicode whitespace (e.g. \u00a0),
// invalid JSON, trailing tokens (e.g. '{} {}'), null, arrays, and primitives (R15-07, R16-05, R17-05, R17-07).
func decodeStrictJSONObject(raw, ctxLabel string) (map[string]any, error) {
	var obj map[string]any
	if err := decodeStrictJSONValue(raw, ctxLabel, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return nil, fmt.Errorf("%w: %s must be a JSON object, got null", ErrInvalidLegacyData, ctxLabel)
	}
	return obj, nil
}

// decodeStrictJSONArray strictly decodes a single JSON array with Decoder.UseNumber() directly from
// original bytes, rejecting null, objects, primitives, non-JSON whitespace, and trailing tokens (R17-02, R17-05, R17-07).
func decodeStrictJSONArray(raw, ctxLabel string) ([]any, error) {
	var arr []any
	if err := decodeStrictJSONValue(raw, ctxLabel, &arr); err != nil {
		return nil, err
	}
	if arr == nil {
		return nil, fmt.Errorf("%w: %s must be a JSON array, got null", ErrInvalidLegacyData, ctxLabel)
	}
	return arr, nil
}

// validateStrictRFC8259JSON validates that raw is a single valid RFC 8259 JSON value with ONLY
// RFC 8259 surrounding whitespace (' ', '\t', '\r', '\n') — rejecting NBSP (\u00a0), ZWSP (\u200b),
// BOM (\ufeff), trailing tokens, and malformed JSON (R18-06).
func validateStrictRFC8259JSON(raw, ctxLabel string) error {
	var v any
	return decodeStrictJSONValue(raw, ctxLabel, &v)
}

// validateOptionalStrictJSONColumns validates EVERY listed column that is present and non-NULL in row r
// via validateStrictRFC8259JSON so no passthrough JSON column can carry malformed JSON or non-JSON Unicode whitespace (R18-06).
func validateOptionalStrictJSONColumns(r map[string]any, rowLabel string, cols ...string) error {
	for _, col := range cols {
		if raw, present := rowHasPresentValue(r, col); present {
			if err := validateStrictRFC8259JSON(raw, rowLabel+"."+col); err != nil {
				return err
			}
		}
	}
	return nil
}

// decodeOptionalStrictJSONObject returns an empty map when all candidate columns are absent or SQL NULL,
// and strictly validates any present non-NULL value (including empty/whitespace-only strings) via
// decodeStrictJSONObject (R16-05, R17-05, R17-07).
func decodeOptionalStrictJSONObject(r map[string]any, ctxLabel string, keys ...string) (map[string]any, error) {
	raw, present := rowHasPresentValue(r, keys...)
	if !present {
		return map[string]any{}, nil
	}
	return decodeStrictJSONObject(raw, ctxLabel)
}

// validateUTF8Value recursively verifies that all string values are valid UTF-8 so encoding/json
// NEVER silently coerces malformed bytes into colliding U+FFFD replacement characters (R15-09).
func validateUTF8Value(v any) error {
	switch x := v.(type) {
	case string:
		if !utf8.ValidString(x) {
			return fmt.Errorf("%w: invalid UTF-8 string value", ErrInvalidLegacyData)
		}
	case json.Number:
		if !utf8.ValidString(string(x)) {
			return fmt.Errorf("%w: invalid UTF-8 json.Number value", ErrInvalidLegacyData)
		}
	case []string:
		for _, s := range x {
			if !utf8.ValidString(s) {
				return fmt.Errorf("%w: invalid UTF-8 string element", ErrInvalidLegacyData)
			}
		}
	case []any:
		for _, elem := range x {
			if err := validateUTF8Value(elem); err != nil {
				return err
			}
		}
	case map[string]any:
		for k, val := range x {
			if !utf8.ValidString(k) {
				return fmt.Errorf("%w: invalid UTF-8 map key", ErrInvalidLegacyData)
			}
			if err := validateUTF8Value(val); err != nil {
				return err
			}
		}
	}
	return nil
}

type importedBotInfo struct {
	id       string
	name     string
	inserted bool
}

// runImportProjectionTx executes the complete deterministic legacy -> 0.8.0 DB projection inside tx
// and populates reconcileExpected for canonical streaming verification (P0-2a, P0-2b, P0-2c, R14-07).
func runImportProjectionTx(
	ctx context.Context,
	tx *sql.Tx,
	targetMainPath string,
	legacy *legacyReader,
	legacyDataDir, targetDataDir string,
	retention retentionPolicy,
	verifyOnly bool,
	emitProgress func(stage, detail string),
	report *ImportReport,
) (plan pendingCopyPlan, srcEventCount, srcTraceCount, srcInterCount int, srcChunkBytes int64, reconcileExpected *reconcileExpectations, err error) {
	return runImportProjectionTxWithExtra(
		ctx, tx, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, verifyOnly, nil, emitProgress, report,
	)
}

func runImportProjectionTxWithExtra(
	ctx context.Context,
	tx *sql.Tx,
	targetMainPath string,
	legacy *legacyReader,
	legacyDataDir, targetDataDir string,
	retention retentionPolicy,
	verifyOnly bool,
	extraRowTables map[string]bool,
	emitProgress func(stage, detail string),
	report *ImportReport,
) (plan pendingCopyPlan, srcEventCount, srcTraceCount, srcInterCount int, srcChunkBytes int64, reconcileExpected *reconcileExpectations, err error) {
	// R8-02 & R8-03: Re-verify main ownership and absence of attached databases INSIDE the
	// active transaction on the actual writer connection before executing any SQL.
	txMainPath, err := inspectTargetDBList(ctx, tx, "writer-tx")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if txMainPath != targetMainPath {
		return plan, 0, 0, 0, 0, nil, fmt.Errorf("%w: writer transaction main database changed (%q vs %q)", ErrInvalidOptions, txMainPath, targetMainPath)
	}
	if err := verifyMainOwnershipOnQuerier(ctx, tx, "writer-tx"); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	reconcileExpected = newReconcileExpectations(verifyOnly)
	reconcileExpected.extraRowTables = extraRowTables
	reconcileExpected.bindPointVerifyBatcher(ctx, tx)
	if err := reconcileExpected.snapshotPreExisting(ctx, tx); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	knownWorkspaces, err := loadExistingIDs(ctx, tx, "workspaces")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownAgents, err := loadExistingIDs(ctx, tx, "agents")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownTasks, err := loadExistingIDs(ctx, tx, "tasks")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownSessions, err := loadExistingIDs(ctx, tx, "sessions")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownTurns, err := loadExistingIDs(ctx, tx, "turns")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownBots, err := loadExistingIDs(ctx, tx, "pa_bots")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	knownSchedules, err := loadExistingIDs(ctx, tx, "schedules")
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// P0-2b & P0-02 & P1-C: Compute the complete transitive retention dependency closure
	// (including schedule runs and fork/parent ancestry) so pruning never breaks FKs or logical refs.
	var pinnedSessions map[string]bool
	if retention.enabled {
		pinnedSessions, err = collectPinnedSessionIDs(ctx, legacy, retention)
		if err != nil {
			return plan, 0, 0, 0, 0, nil, err
		}
	}
	prunedSessions := map[string]bool{}
	prunedTurns := map[string]bool{}

	if emitProgress != nil {
		emitProgress("importing settings", "migrating settings, workspaces, and agents")
	}

	// 1. Settings (SQL config defaults first, THEN settings.json with higher precedence, P0-07, R2-04, R14-06)
	if err := importConfigTable(ctx, legacy, tx, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importLegacySettingsJSON(ctx, tx, legacyDataDir, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 2. Workspaces
	if err := importWorkspaces(ctx, legacy, tx, knownWorkspaces, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 3. Agents (agents.json v6 + optional agents table), SQL-only mcp_servers table (P2-1), and multi-scope official quotas (R2-04).
	if err := importLegacyAgentsJSON(ctx, tx, legacyDataDir, knownAgents, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importAgentsTable(ctx, legacy, tx, knownAgents, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importMCPServersTable(ctx, legacy, tx, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importOfficialQuotas(ctx, legacy, tx, knownAgents, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 4. Tasks
	if err := importTasks(ctx, legacy, tx, knownTasks, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	if emitProgress != nil {
		emitProgress("importing sessions", "migrating sessions, turns, events, and artifacts")
	}

	// 5. Sessions (preserving NULL workspace_id, usage, config revisions & retention filtering, P0-03, P0-2b, R2-04)
	if err := importSessions(ctx, legacy, tx, knownWorkspaces, knownTasks, knownAgents, knownSessions, retention, pinnedSessions, prunedSessions, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 6. Turns, Events & Artifacts (streamed!), Queue, Proxy Interactions.
	// P0-2a & P2-01: trace_events are intentionally skipped (0.8.0 trace_events stays intact and empty)
	// and legacy proxy_replay_{streams,turns,events} are permanently dropped (zero config entries written);
	// record exact source row counts for both in report.Pruned.
	if legacy.hasTable("trace_events") {
		var cnt int
		if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM trace_events`).Scan(&cnt); err == nil {
			report.Pruned.TraceEventsSkipped = cnt
		}
	}
	for _, replayTbl := range []string{"proxy_replay_streams", "proxy_replay_turns", "proxy_replay_events"} {
		if legacy.hasTable(replayTbl) {
			var cnt int
			if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+replayTbl).Scan(&cnt); err == nil {
				report.Pruned.ProxyReplayDropped += cnt
			}
		}
	}

	if err := importTurns(ctx, legacy, tx, knownSessions, knownTurns, prunedSessions, prunedTurns, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	srcEventCount, srcChunkBytes, err = importEventsAndArtifacts(ctx, legacy, tx, knownSessions, knownTurns, prunedSessions, prunedTurns, emitProgress, reconcileExpected, report)
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importQueueEntries(ctx, legacy, tx, knownSessions, prunedSessions, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	srcTraceCount = 0
	var interIDMap map[string]string
	srcInterCount, interIDMap, err = importProxyInteractions(ctx, legacy, tx, knownSessions, knownTurns, prunedSessions, reconcileExpected, report)
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	if emitProgress != nil {
		emitProgress("importing bots", "migrating schedules, bots, channels, and inbox")
	}

	// 7. Schedules, Runs & Confirmations
	if err := importSchedules(ctx, legacy, tx, knownSessions, knownSchedules, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importScheduleRuns(ctx, legacy, tx, knownSchedules, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importScheduleConfirmations(ctx, legacy, tx, knownSchedules, knownSessions, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 8. PA Bots, Jobs, Assignments, Asks, Events, Connectors & Connector Audits
	importedBots, err := importPABots(ctx, legacy, tx, knownAgents, knownSessions, knownBots, reconcileExpected, report)
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	for _, b := range importedBots {
		plan.BotIDs = append(plan.BotIDs, b.id)
	}
	knownJobs := map[string]bool{}
	if err := importPAJobs(ctx, legacy, tx, knownBots, knownJobs, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importPAAssignments(ctx, legacy, tx, knownBots, knownJobs, knownSessions, prunedSessions, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importPAAsks(ctx, legacy, tx, knownBots, knownJobs, knownSessions, interIDMap, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importPAEvents(ctx, legacy, tx, knownBots, knownJobs, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	plan.ManagedConnectors, err = importPAConnectors(ctx, legacy, tx, knownBots, reconcileExpected, report)
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importPAConnectorAudits(ctx, legacy, tx, knownBots, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 9. Unified Local-First IM (verbatim IDs + injective composite keys + lossless metadata reconciliation, R14-01..R14-06)
	plan.GroupAttachments, err = importPAIntoUnifiedIM(ctx, legacy, tx, importedBots, knownBots, legacyDataDir, targetDataDir, reconcileExpected, report)
	if err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// 10. Translations (mapping TS record_json.text -> translated_text + documents, P0-06) & Inbox
	if err := importTranslations(ctx, legacy, tx, prunedSessions, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}
	if err := importInboxItems(ctx, legacy, tx, reconcileExpected, report); err != nil {
		return plan, 0, 0, 0, 0, nil, err
	}

	// P0-02: Validate logical reference integrity independently of SQLite FKs when sessions were pruned.
	if len(prunedSessions) > 0 {
		if err := validateRetainedLogicalReferences(ctx, tx, prunedSessions); err != nil {
			return plan, 0, 0, 0, 0, nil, err
		}
	}

	return plan, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, reconcileExpected, nil
}

// collectPinnedSessionIDs computes the complete transitive retention dependency closure BEFORE
// pruning any sessions so user-pinned sessions, active schedules (control + target), retained
// schedule_runs targets, pending confirmations, PA bots, DM lifetimes, channel epochs, active PA
// work/assignments, open asks, actionable inbox targets, AND transitive fork/parent ancestry for
// every retained session are ALL protected regardless of RetainDays age cutoff (P0-02, P1-C).
func collectPinnedSessionIDs(ctx context.Context, legacy *legacyReader, retention retentionPolicy) (map[string]bool, error) {
	pinned := make(map[string]bool)
	pinQuery := func(table, query, col string) error {
		return legacy.streamRows(ctx, query, func(r map[string]any) error {
			if sid := rowString(r, col); sid != "" {
				pinned[sid] = true
			}
			return nil
		})
	}

	// 1. User-pinned sessions (pinned=1 or pinned_at IS NOT NULL).
	if legacy.hasTable("sessions") {
		var conds []string
		if legacy.hasColumn("sessions", "pinned") {
			conds = append(conds, "COALESCE(pinned, 0) != 0")
		}
		if legacy.hasColumn("sessions", "pinned_at") {
			conds = append(conds, "(pinned_at IS NOT NULL AND pinned_at != '')")
		}
		if len(conds) > 0 {
			if err := pinQuery("sessions", `SELECT id FROM sessions WHERE `+strings.Join(conds, " OR "), "id"); err != nil {
				return nil, fmt.Errorf("importer: collect pinned sessions: %w", err)
			}
		}
	}

	// 2. PA Bots primary sessions, DM lifetimes, channel epochs, and bot session tables.
	for _, spec := range []struct{ tbl, col string }{
		{"pa_bots", "session_id"},
		{"pa_dm_lifetimes", "session_id"},
		{"pa_channel_epochs", "session_id"},
		{"pa_bot_sessions", "session_id"},
		{"im_conversations", "session_id"},
		{"pa_conversations", "session_id"},
	} {
		if legacy.hasTable(spec.tbl) && legacy.hasColumn(spec.tbl, spec.col) {
			q := fmt.Sprintf(`SELECT %s FROM %s WHERE %s IS NOT NULL AND %s != ''`, spec.col, spec.tbl, spec.col, spec.col)
			if err := pinQuery(spec.tbl, q, spec.col); err != nil {
				return nil, fmt.Errorf("importer: collect %s pinned sessions: %w", spec.tbl, err)
			}
		}
	}

	// 3. Active/non-terminal PA assignments, PA jobs, and PA work items.
	const terminalStatuses = `('completed', 'failed', 'cancelled', 'canceled', 'done', 'closed', 'archived')`
	for _, tbl := range []string{"pa_assignments", "pa_jobs", "pa_work_items"} {
		if legacy.hasTable(tbl) && legacy.hasColumn(tbl, "session_id") {
			q := fmt.Sprintf(`SELECT session_id FROM %s WHERE session_id IS NOT NULL AND session_id != ''`, tbl)
			if legacy.hasColumn(tbl, "status") {
				q += ` AND LOWER(COALESCE(status, 'open')) NOT IN ` + terminalStatuses
			}
			if err := pinQuery(tbl, q, "session_id"); err != nil {
				return nil, fmt.Errorf("importer: collect active %s pinned sessions: %w", tbl, err)
			}
		}
	}

	// 4. Active/non-archived schedules (BOTH control_session_id AND session target_id).
	if legacy.hasTable("schedules") {
		whereActive := `1=1`
		if legacy.hasColumn("schedules", "status") {
			whereActive = `LOWER(COALESCE(status, 'active')) NOT IN ('archived', 'deleted', 'cancelled', 'canceled')`
		}
		if err := legacy.streamRows(ctx, `SELECT * FROM schedules WHERE `+whereActive, func(r map[string]any) error {
			if cs := rowString(r, "control_session_id"); cs != "" {
				pinned[cs] = true
			}
			tk := strings.ToLower(strings.TrimSpace(rowString(r, "target_kind")))
			if tk == "" || tk == "session" {
				if tid := rowString(r, "target_id"); tid != "" {
					pinned[tid] = true
				}
			}
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: collect active schedule pinned sessions: %w", err)
		}
	}

	// 4b. P1-C: Retained schedule_runs session targets (all schedules and runs are retained).
	if legacy.hasTable("schedule_runs") {
		if err := legacy.streamRows(ctx, `SELECT * FROM schedule_runs`, func(r map[string]any) error {
			for _, col := range []string{"target_session_id", "session_id"} {
				if sid := rowString(r, col); sid != "" {
					pinned[sid] = true
				}
			}
			if rawAnchor := rowString(r, "fork_anchor_json"); rawAnchor != "" {
				var obj map[string]any
				if err := json.Unmarshal([]byte(rawAnchor), &obj); err == nil {
					extractInboxSessionIDs(obj, pinned)
				}
			}
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: collect schedule_runs pinned sessions: %w", err)
		}
	}

	// 5. Pending schedule confirmations.
	if legacy.hasTable("schedule_confirmations") && legacy.hasColumn("schedule_confirmations", "control_session_id") {
		q := `SELECT control_session_id FROM schedule_confirmations WHERE control_session_id IS NOT NULL AND control_session_id != ''`
		if legacy.hasColumn("schedule_confirmations", "status") {
			q += ` AND LOWER(COALESCE(status, 'pending')) IN ('pending', 'open')`
		}
		if err := pinQuery("schedule_confirmations", q, "control_session_id"); err != nil {
			return nil, fmt.Errorf("importer: collect pending schedule_confirmations pinned sessions: %w", err)
		}
	}

	// 6. Open/pending PA asks.
	if legacy.hasTable("pa_asks") && legacy.hasColumn("pa_asks", "session_id") {
		q := `SELECT session_id FROM pa_asks WHERE session_id IS NOT NULL AND session_id != ''`
		if legacy.hasColumn("pa_asks", "status") {
			q += ` AND LOWER(COALESCE(status, 'pending')) IN ('pending', 'open')`
		}
		if err := pinQuery("pa_asks", q, "session_id"); err != nil {
			return nil, fmt.Errorf("importer: collect open pa_asks pinned sessions: %w", err)
		}
	}

	// 7. Actionable (non-terminal / pending) inbox items targeting a session.
	if legacy.hasTable("inbox_items") && legacy.hasColumn("inbox_items", "target_json") {
		if err := legacy.streamRows(ctx, `SELECT * FROM inbox_items WHERE target_json IS NOT NULL AND target_json != ''`, func(r map[string]any) error {
			if rowBoolInt(r, "terminal", "closed_at") != 0 {
				return nil
			}
			status := strings.ToLower(strings.TrimSpace(rowString(r, "status")))
			if status != "" && status != "pending" && status != "open" {
				return nil
			}
			rawTarget := rowString(r, "target_json")
			var obj map[string]any
			if err := json.Unmarshal([]byte(rawTarget), &obj); err != nil {
				return nil
			}
			extractInboxSessionIDs(obj, pinned)
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: collect actionable inbox pinned sessions: %w", err)
		}
	}

	// 8. P1-C: Compute transitive fork/parent ancestry closure for EVERY retained session
	// (age-retained, unknown-age, or pinned) so retained forks never point to a pruned parent!
	if legacy.hasTable("sessions") {
		parentEdges := make(map[string][]string)
		worklist := make([]string, 0)
		visited := make(map[string]bool)
		if err := legacy.streamRows(ctx, `SELECT * FROM sessions`, func(r map[string]any) error {
			id := rowString(r, "id")
			if id == "" {
				return nil
			}
			parents := extractSessionParentIDs(r)
			if len(parents) > 0 {
				parentEdges[id] = parents
			}

			retained := pinned[id]
			if !retained && retention.enabled {
				_, hasCreated := rowHasPresentValue(r, "created_at")
				_, hasUpdated := rowHasPresentValue(r, "updated_at")
				if !hasCreated && !hasUpdated {
					retained = true
				} else {
					var rawTS any
					if v, ok := r["updated_at"]; ok && v != nil {
						rawTS = v
					} else if v, ok := r["created_at"]; ok && v != nil {
						rawTS = v
					}
					if rawTS == nil {
						retained = true
					} else if normTS, valid := parseTimestampValue(rawTS); !valid {
						retained = true
					} else if effTime, pErr := parseNormalizedTimestampInstant(normTS); pErr != nil || !effTime.Before(retention.cutoff) {
						retained = true
					}
				}
			}
			if retained && !visited[id] {
				visited[id] = true
				worklist = append(worklist, id)
			}
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: compute fork ancestry closure: %w", err)
		}
		for len(worklist) > 0 {
			cur := worklist[len(worklist)-1]
			worklist = worklist[:len(worklist)-1]
			for _, parentID := range parentEdges[cur] {
				if parentID == "" {
					continue
				}
				pinned[parentID] = true
				if !visited[parentID] {
					visited[parentID] = true
					worklist = append(worklist, parentID)
				}
			}
		}
	}

	return pinned, nil
}

func extractSessionParentIDs(r map[string]any) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	for _, col := range []string{"origin_session_id", "fork_from_session_id", "parent_session_id", "created_by_session_id"} {
		add(rowString(r, col))
	}
	if rawFork := rowString(r, "fork_origin_json"); rawFork != "" {
		var obj map[string]any
		if err := json.Unmarshal([]byte(rawFork), &obj); err == nil {
			for _, k := range []string{"session_id", "sessionId", "parent_session_id", "parentSessionId", "origin_session_id", "originSessionId"} {
				if v, ok := obj[k].(string); ok {
					add(v)
				}
			}
		}
	}
	return out
}

func extractInboxSessionIDs(obj map[string]any, pinned map[string]bool) {
	for _, key := range []string{"session_id", "sessionId", "control_session_id", "controlSessionId", "target_session_id", "targetSessionId"} {
		if v, ok := obj[key].(string); ok && v != "" {
			pinned[v] = true
		}
	}
	if nested, ok := obj["target"].(map[string]any); ok {
		extractInboxSessionIDs(nested, pinned)
	}
}

// validateRetainedLogicalReferences independently verifies after projection that no active
// schedule target/control, retained schedule run target, or retained session fork/creator
// parent references a pruned session (P0-02, P1-C).
func validateRetainedLogicalReferences(ctx context.Context, tx *sql.Tx, prunedSessions map[string]bool) error {
	// 1. Active schedules (control_session_id + session target_id).
	rows, err := tx.QueryContext(ctx, `
		SELECT id, COALESCE(control_session_id, ''), target_kind, target_id
		FROM main.schedules
		WHERE LOWER(status) NOT IN ('archived', 'deleted', 'cancelled', 'canceled')
	`)
	if err != nil {
		return fmt.Errorf("importer: validate active schedule session refs: %w", err)
	}
	for rows.Next() {
		var id, ctrl, tKind, tID string
		if err := rows.Scan(&id, &ctrl, &tKind, &tID); err != nil {
			_ = rows.Close()
			return err
		}
		if ctrl != "" && prunedSessions[ctrl] {
			_ = rows.Close()
			return fmt.Errorf("%w: active schedule %q control_session_id %q was pruned", ErrReconciliationFailed, id, ctrl)
		}
		if (tKind == "" || tKind == "session") && tID != "" && prunedSessions[tID] {
			_ = rows.Close()
			return fmt.Errorf("%w: active schedule %q target session %q was pruned", ErrReconciliationFailed, id, tID)
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	// 2. P1-C: Retained sessions' fork_origin_json parent session references.
	forkRows, err := tx.QueryContext(ctx, `
		SELECT id, fork_origin_json FROM main.sessions
		WHERE fork_origin_json IS NOT NULL AND fork_origin_json != ''
	`)
	if err != nil {
		return fmt.Errorf("importer: validate retained fork origin refs: %w", err)
	}
	for forkRows.Next() {
		var id, rawFork string
		if err := forkRows.Scan(&id, &rawFork); err != nil {
			_ = forkRows.Close()
			return err
		}
		var obj map[string]any
		if json.Unmarshal([]byte(rawFork), &obj) == nil {
			for _, k := range []string{"session_id", "sessionId", "parent_session_id", "parentSessionId", "origin_session_id", "originSessionId"} {
				if p, ok := obj[k].(string); ok && p != "" && prunedSessions[p] {
					_ = forkRows.Close()
					return fmt.Errorf("%w: retained session %q fork origin parent %q was pruned", ErrReconciliationFailed, id, p)
				}
			}
		}
	}
	if err := forkRows.Err(); err != nil {
		_ = forkRows.Close()
		return err
	}
	_ = forkRows.Close()

	// 3. P1-C: Retained schedule_run target_session_id & session created_by_session_id metadata refs.
	metaRows, err := tx.QueryContext(ctx, `
		SELECT key, value FROM main.config
		WHERE key LIKE 'import.legacy_meta.schedule_run.%' OR key LIKE 'import.legacy_meta.session.%'
	`)
	if err != nil {
		return fmt.Errorf("importer: validate retained legacy meta session refs: %w", err)
	}
	defer metaRows.Close()
	for metaRows.Next() {
		var k, rawVal string
		if err := metaRows.Scan(&k, &rawVal); err != nil {
			return err
		}
		var obj map[string]any
		if json.Unmarshal([]byte(rawVal), &obj) != nil {
			continue
		}
		if strings.HasPrefix(k, "import.legacy_meta.schedule_run.") {
			if sid, ok := obj["target_session_id"].(string); ok && sid != "" && prunedSessions[sid] {
				return fmt.Errorf("%w: retained schedule_run %q target_session_id %q was pruned", ErrReconciliationFailed, k, sid)
			}
		}
		if strings.HasPrefix(k, "import.legacy_meta.session.") {
			if sid, ok := obj["created_by_session_id"].(string); ok && sid != "" && prunedSessions[sid] {
				return fmt.Errorf("%w: retained session %q created_by_session_id %q was pruned", ErrReconciliationFailed, k, sid)
			}
		}
	}
	return metaRows.Err()
}

// verifyCommittedTargetAgainstLegacy builds the exact canonical streaming reconciliation digests by
// projecting the legacy snapshot inside a strictly rolled-back transaction, then verifies EVERY
// expected table digest and chunk digest directly against the untouched committed target DB.
// If any committed target table has extra post-import rows beyond the legacy dataset, it runs a
// bounded-memory per-key verification pass so tampered imported rows are still caught (P0-2c, P1-03, R14-07).
func verifyCommittedTargetAgainstLegacy(
	ctx context.Context,
	writerConn *sql.Conn,
	targetMainPath string,
	legacy *legacyReader,
	legacyDataDir, targetDataDir string,
	retention retentionPolicy,
	report *ImportReport,
) error {
	runPass := func(extraRowTables map[string]bool) (*reconcileExpectations, *ImportReport, int, int, int, int64, error) {
		verifyReport := &ImportReport{
			DryRun:       true,
			RetainDays:   retention.days,
			SourceDBPath: report.SourceDBPath,
			SourceSHA256: report.SourceSHA256,
		}
		prevReport := legacy.report
		legacy.report = verifyReport
		defer func() { legacy.report = prevReport }()

		tx, err := writerConn.BeginTx(ctx, nil)
		if err != nil {
			return nil, nil, 0, 0, 0, 0, fmt.Errorf("importer: begin retry verification transaction: %w", err)
		}
		_, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, reconcileExpected, projErr := runImportProjectionTx(
			ctx, tx, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, true, nil, verifyReport,
		)
		if reconcileExpected != nil && len(extraRowTables) > 0 {
			reconcileExpected.extraRowTables = extraRowTables
		}
		// ALWAYS roll back BEFORE verifying so deleted target rows are NEVER masked by temporary inserts!
		_ = tx.Rollback()
		if projErr != nil {
			return nil, nil, 0, 0, 0, 0, projErr
		}
		if verifyReport.fatalDataErr != nil {
			return nil, nil, 0, 0, 0, 0, verifyReport.fatalDataErr
		}
		return reconcileExpected, verifyReport, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, nil
	}

	reconcileExpected, verifyReport, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, err := runPass(nil)
	if err != nil {
		return err
	}
	if err := reconcileImportOnQuerier(ctx, writerConn, srcEventCount, srcTraceCount, srcInterCount, srcChunkBytes, reconcileExpected, verifyReport); err != nil {
		return err
	}

	// P1-03: Detect any committed table that has extra post-import rows (actualCount > wantCount);
	// streaming table-wide digest cannot compare unequal-size sets, so verify the imported key set
	// independently in bounded-memory batches against writerConn!
	extraTables := map[string]bool{}
	for tbl, d := range reconcileExpected.digests {
		countSQL := fmt.Sprintf("SELECT COUNT(*) FROM main.%s", tbl)
		if d.whereAll != "" {
			countSQL += " WHERE " + d.whereAll
		}
		var actualCount int64
		if qErr := writerConn.QueryRowContext(ctx, countSQL).Scan(&actualCount); qErr == nil && actualCount > d.count {
			extraTables[tbl] = true
		}
	}
	if reconcileExpected.chunkDigest.count > 0 {
		var actualChunks int64
		if qErr := writerConn.QueryRowContext(ctx, `SELECT COUNT(*) FROM main.event_artifact_chunks`).Scan(&actualChunks); qErr == nil && actualChunks > reconcileExpected.chunkDigest.count {
			extraTables["event_artifact_chunks"] = true
		}
	}
	if len(extraTables) > 0 {
		// Re-project in a rolled-back tx with extraRowTables active: expectRowInsert/expectChunkInsert
		// queues and flushes bounded batches of 512 rows verified against writerConn!
		verifyReport2 := &ImportReport{
			DryRun:       true,
			RetainDays:   retention.days,
			SourceDBPath: report.SourceDBPath,
			SourceSHA256: report.SourceSHA256,
		}
		prevReport := legacy.report
		legacy.report = verifyReport2
		defer func() { legacy.report = prevReport }()

		tx2, err := writerConn.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("importer: begin extra-rows key-set verification tx: %w", err)
		}
		reconcileExpected2, projErr2 := runExtraRowsKeySetVerifyTx(
			ctx, tx2, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, extraTables, verifyReport2,
		)
		_ = tx2.Rollback()
		if projErr2 != nil {
			return projErr2
		}
		if reconcileExpected2.conflictErr != nil {
			return reconcileExpected2.conflictErr
		}
		for _, want := range reconcileExpected2.verifyPointRows {
			if err := verifySingleExpectedRow(ctx, writerConn, want); err != nil {
				return err
			}
		}
	}

	report.Reconciliation = verifyReport.Reconciliation
	return nil
}

func runExtraRowsKeySetVerifyTx(
	ctx context.Context,
	tx *sql.Tx,
	targetMainPath string,
	legacy *legacyReader,
	legacyDataDir, targetDataDir string,
	retention retentionPolicy,
	extraTables map[string]bool,
	report *ImportReport,
) (*reconcileExpectations, error) {
	// Pre-create reconcileExpectations with extraRowTables enabled so every row in those tables
	// is verified in bounded batches of 512 directly against tx (which sees the committed rows
	// untouched because INSERT OR IGNORE does not modify existing rows).
	_, _, _, _, _, exp, err := runImportProjectionTxWithExtra(
		ctx, tx, targetMainPath, legacy, legacyDataDir, targetDataDir, retention, true, extraTables, nil, report,
	)
	return exp, err
}

// saveLegacyMetaPreservePresentTx persists meta into main.config preserving ALL keys present in
// meta — including explicitly present empty strings "" and zero integers 0 and nil values — with
// strict UTF-8 validation, duplicate key detection, non-overwriting INSERT OR IGNORE, and full
// canonical reconciliation (R18-05).
func saveLegacyMetaPreservePresentTx(
	ctx context.Context,
	tx *sql.Tx,
	expected *reconcileExpectations,
	entity, id string,
	meta map[string]any,
) error {
	if len(meta) == 0 {
		return nil
	}
	if !utf8.ValidString(entity) || !utf8.ValidString(id) {
		return fmt.Errorf("%w: invalid UTF-8 in legacy metadata key (%q, %q)", ErrInvalidLegacyData, entity, id)
	}
	if err := validateUTF8Value(meta); err != nil {
		return fmt.Errorf("legacy metadata %s.%s: %w", entity, id, err)
	}
	key := legacyMetaPrefix + entity + "." + id
	if expected != nil {
		if expected.seenMetaKeys[key] {
			return fmt.Errorf("%w: duplicate legacy metadata key %q", ErrInvalidLegacyData, key)
		}
		expected.seenMetaKeys[key] = true
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	val := string(raw)
	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO main.config (key, value, updated_at)
		VALUES (?, ?, datetime('now'))
	`, key, val)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	expected.expectRowInsert("config", []string{"key", "value"}, "key = ?", []any{key}, n > 0, key, val)
	return nil
}

// saveLegacyMetaExactReconciledTx persists a lossless metadata record into main.config
// preserving exact non-empty string values (no TrimSpace), failing closed BEFORE commit if a
// duplicate key would overwrite a distinct record in the same import batch, refusing to overwrite
// pre-existing divergent values (INSERT OR IGNORE), and registering the exact persisted (key, value)
// tuple in expected for canonical DB reconciliation (R13-01, R14-06).
func saveLegacyMetaExactReconciledTx(
	ctx context.Context,
	tx *sql.Tx,
	expected *reconcileExpectations,
	entity, id string,
	meta map[string]any,
) error {
	clean := map[string]any{}
	for k, v := range meta {
		if v == nil {
			continue
		}
		if s, ok := v.(string); ok && s == "" {
			continue
		}
		clean[k] = v
	}
	if len(clean) == 0 {
		return nil
	}
	if !utf8.ValidString(entity) || !utf8.ValidString(id) {
		return fmt.Errorf("%w: invalid UTF-8 in legacy metadata key (%q, %q)", ErrInvalidLegacyData, entity, id)
	}
	if err := validateUTF8Value(clean); err != nil {
		return fmt.Errorf("legacy metadata %s.%s: %w", entity, id, err)
	}
	key := legacyMetaPrefix + entity + "." + id
	if expected != nil {
		if expected.seenMetaKeys[key] {
			return fmt.Errorf("%w: duplicate legacy metadata key %q", ErrInvalidLegacyData, key)
		}
		expected.seenMetaKeys[key] = true
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		return err
	}
	val := string(raw)
	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO main.config (key, value, updated_at)
		VALUES (?, ?, datetime('now'))
	`, key, val)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	expected.expectRowInsert("config", []string{"key", "value"}, "key = ?", []any{key}, n > 0, key, val)
	return nil
}

func loadExistingIDs(ctx context.Context, tx *sql.Tx, table string) (map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, fmt.Sprintf(`SELECT id FROM main.%s`, table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

func importConfigTable(ctx context.Context, legacy *legacyReader, tx *sql.Tx, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("config") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM config`, func(r map[string]any) error {
		expected.recordSource("config")
		k := rowString(r, "key")
		if k == "" {
			return fmt.Errorf("%w: config row has empty key", ErrInvalidLegacyData)
		}
		if isReservedInternalConfigKey(k) {
			return fmt.Errorf("%w: legacy config row uses reserved internal key %q", ErrInvalidLegacyData, k)
		}
		v := rowString(r, "value")
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.config (key, value, updated_at)
			VALUES (?, ?, datetime('now'))
		`, k, v)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Settings++
		}
		expected.expectRowInsert("config", []string{"key", "value"}, "key = ?", []any{k}, n > 0, k, v)
		expected.recordAccounted("config")
		return nil
	})
}

func importWorkspaces(ctx context.Context, legacy *legacyReader, tx *sql.Tx, known map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("workspaces") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM workspaces`, func(r map[string]any) error {
		expected.recordSource("workspaces")
		id := rowString(r, "id")
		name := rowString(r, "name")
		path := rowString(r, "path")
		if id == "" || path == "" {
			return fmt.Errorf("%w: workspace row has empty id or path", ErrInvalidLegacyData)
		}
		if name == "" {
			name = filepath.Base(path)
		}
		sortOrder := rowInt(r, 0, "sort_order")
		hidden := rowBoolInt(r, "hidden")
		pinned := rowBoolInt(r, "pinned")
		createdAt := rowTimestampStrict(r, "", report, "workspaces:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "workspaces:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.workspaces (id, name, path, sort_order, hidden, pinned, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, path, sortOrder, hidden, pinned, createdAt, updatedAt)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			report.Counts.Workspaces++
			known[id] = true
			expected.expectRowInsert("workspaces", []string{"id", "name", "path", "sort_order", "hidden", "pinned", "created_at", "updated_at"}, "id = ?", []any{id}, true,
				id, name, path, sortOrder, hidden, pinned, createdAt, updatedAt)
		} else {
			var existingID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM main.workspaces WHERE id = ?`, id).Scan(&existingID); err == nil {
				known[id] = true
				expected.expectRowInsert("workspaces", []string{"id", "name", "path", "sort_order", "hidden", "pinned", "created_at", "updated_at"}, "id = ?", []any{id}, false,
					id, name, path, sortOrder, hidden, pinned, createdAt, updatedAt)
			} else {
				return fmt.Errorf("%w: workspace %q collides on duplicate path %q", ErrReconciliationFailed, id, path)
			}
		}
		expected.recordAccounted("workspaces")
		return nil
	})
}

func importAgentsTable(ctx context.Context, legacy *legacyReader, tx *sql.Tx, known map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("agents") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM agents`, func(r map[string]any) error {
		expected.recordSource("agents")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: agents row has empty id", ErrInvalidLegacyData)
		}
		name := rowString(r, "name")
		if name == "" {
			name = id
		}
		pluginID := rowString(r, "plugin_id", "pluginId", "executor")
		executor := rowString(r, "executor", "plugin_id", "pluginId")
		if pluginID == "" {
			pluginID = "unknown"
		}
		if executor == "" {
			executor = pluginID
		}
		enabled := 1
		if _, ok := r["enabled"]; ok {
			enabled = rowBoolInt(r, "enabled")
		}
		homeMode := rowString(r, "home_mode")
		if homeMode == "" {
			homeMode = "managed"
		}
		homePath := rowNullString(r, "home_path")
		if err := validateOptionalStrictJSONColumns(r, "agents:"+id, "runtime_json", "config_json"); err != nil {
			return err
		}
		rtJSON := rowNullString(r, "runtime_json")
		cfgJSON := rowNullString(r, "config_json")
		sortOrder := rowInt(r, 0, "sort_order")
		createdAt := rowTimestampStrict(r, "", report, "agents:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "agents:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.agents (
				id, name, plugin_id, executor, enabled, home_mode, home_path,
				runtime_json, config_json, sort_order, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, pluginID, executor, enabled, homeMode, homePath,
			rtJSON, cfgJSON, sortOrder, createdAt, updatedAt)
		if err != nil {
			return err
		}
		known[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Agents++
		}
		expected.expectRowInsert("agents", []string{
			"id", "name", "plugin_id", "executor", "enabled", "home_mode", "home_path",
			"runtime_json", "config_json", "sort_order", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, name, pluginID, executor, enabled, homeMode, homePath,
			rtJSON, cfgJSON, sortOrder, createdAt, updatedAt)
		expected.recordAccounted("agents")
		return nil
	})
}

// importMCPServersTable imports optional legacy SQL mcp_servers rows only.
// Note (P2-1): Legacy 0.7.x has no authoritative external mcp-servers.json producer;
// only SQL mcp_servers rows (when present in a legacy DB) are imported here.
func importMCPServersTable(ctx context.Context, legacy *legacyReader, tx *sql.Tx, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("mcp_servers") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM mcp_servers`, func(r map[string]any) error {
		expected.recordSource("mcp_servers")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: mcp_servers row has empty id", ErrInvalidLegacyData)
		}
		name := rowString(r, "name")
		if name == "" {
			name = id
		}
		transport := rowString(r, "transport")
		if transport == "" {
			transport = "stdio"
		}
		if err := validateOptionalStrictJSONColumns(r, "mcp_servers:"+id, "args_json", "env_keys_json"); err != nil {
			return err
		}
		argsJSON := rowString(r, "args_json")
		if argsJSON == "" {
			argsJSON = "[]"
		}
		envJSON := rowString(r, "env_keys_json")
		if envJSON == "" {
			envJSON = "[]"
		}
		enabled := 1
		if _, ok := r["enabled"]; ok {
			enabled = rowBoolInt(r, "enabled")
		}
		cmd := rowString(r, "command")
		u := rowString(r, "url")
		createdAt := rowTimestampStrict(r, "", report, "mcp_servers:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "mcp_servers:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.mcp_servers (
				id, name, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, transport, cmd, argsJSON, u, envJSON, enabled, createdAt, updatedAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.MCPServers++
		}
		expected.expectRowInsert("mcp_servers", []string{
			"id", "name", "transport", "command", "args_json", "url", "env_keys_json", "enabled", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, name, transport, cmd, argsJSON, u, envJSON, enabled, createdAt, updatedAt)
		expected.recordAccounted("mcp_servers")
		return nil
	})
}

// importOfficialQuotas preserves every distinct (agent_id, scope_key) snapshot independently
// with injective composite metadata keys without collapsing multiple quota scopes (R2-04, R14-05, R14-06).
func importOfficialQuotas(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownAgents map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("official_quota_snapshots") {
		return nil
	}
	scopesByAgent := map[string][]string{}
	orderSQL := `SELECT * FROM official_quota_snapshots ORDER BY updated_at DESC, rowid ASC`
	if !legacy.hasColumn("official_quota_snapshots", "updated_at") {
		orderSQL = `SELECT * FROM official_quota_snapshots ORDER BY rowid ASC`
	}
	err := legacy.streamRows(ctx, orderSQL, func(r map[string]any) error {
		expected.recordSource("official_quota_snapshots")
		agentID := rowString(r, "agent_id")
		if agentID == "" || !knownAgents[agentID] {
			return fmt.Errorf("%w: official_quota_snapshots references missing agent_id %q", ErrInvalidLegacyData, agentID)
		}
		scopeKey := rowString(r, "scope_key")
		if scopeKey == "" {
			scopeKey = agentID
		}
		status := rowString(r, "status")
		if status == "" {
			status = "ready"
		}
		if err := validateOptionalStrictJSONColumns(r, "official_quota:"+agentID+":"+scopeKey, "windows_json", "balances_json"); err != nil {
			return err
		}
		windowsJSON := rowString(r, "windows_json")
		if windowsJSON == "" {
			windowsJSON = "[]"
		}
		balancesJSON := rowString(r, "balances_json")
		if balancesJSON == "" {
			balancesJSON = "[]"
		}
		authRev := rowNullString(r, "auth_revision")
		errCode := rowNullString(r, "error_code", "error")
		obsAt := rowTimestampStrict(r, "", report, "official_quota:"+agentID+":"+scopeKey, "observed_at", "fetched_at")
		updAt := rowTimestampStrict(r, obsAt, report, "official_quota:"+agentID+":"+scopeKey, "updated_at", "fetched_at")

		// Populate the 0.8.0 summary table with the newest scope for this agent (first in DESC order).
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.official_quota_snapshots (
				agent_id, status, auth_revision, error_code, windows_json, balances_json, observed_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, agentID, status, authRev, errCode, windowsJSON, balancesJSON, obsAt, updAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		expected.expectRowFirstWins("official_quota_snapshots", []string{
			"agent_id", "status", "auth_revision", "error_code", "windows_json", "balances_json", "observed_at", "updated_at",
		}, "agent_id = ?", []any{agentID}, n > 0,
			agentID, status, authRev, errCode, windowsJSON, balancesJSON, obsAt, updAt)

		// R2-04 & R14-05 & R14-06: Persist EVERY distinct (agent_id, scope_key) snapshot via injective tuple key!
		scopedKey := encodeCompositeKey(agentID, scopeKey)
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "official_quota", scopedKey, map[string]any{
			"scope_key":     scopeKey,
			"agent_id":      agentID,
			"plugin_id":     rowString(r, "plugin_id"),
			"source":        rowString(r, "source"),
			"label":         rowString(r, "label"),
			"status":        status,
			"auth_revision": rowString(r, "auth_revision"),
			"error_code":    rowString(r, "error_code", "error"),
			"windows_json":  windowsJSON,
			"balances_json": balancesJSON,
			"observed_at":   obsAt,
			"updated_at":    updAt,
			"eligibility":   rowString(r, "eligibility"),
			"excluded":      rowBoolInt(r, "excluded"),
		}); err != nil {
			return err
		}
		scopesByAgent[agentID] = append(scopesByAgent[agentID], scopeKey)
		report.Counts.OfficialQuotas++
		expected.recordAccounted("official_quota_snapshots")
		return nil
	})
	if err != nil {
		return err
	}
	agentIDs := make([]string, 0, len(scopesByAgent))
	for agentID := range scopesByAgent {
		agentIDs = append(agentIDs, agentID)
	}
	sort.Strings(agentIDs)
	for _, agentID := range agentIDs {
		scopes := scopesByAgent[agentID]
		sort.Strings(scopes)
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "official_quota_scopes", agentID, map[string]any{
			"agent_id": agentID,
			"scopes":   scopes,
		}); err != nil {
			return err
		}
	}
	return nil
}

func importTasks(ctx context.Context, legacy *legacyReader, tx *sql.Tx, known map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("tasks") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM tasks`, func(r map[string]any) error {
		expected.recordSource("tasks")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: tasks row has empty id", ErrInvalidLegacyData)
		}
		name := rowString(r, "name")
		if name == "" {
			name = id
		}
		status := rowString(r, "status")
		if status == "" {
			status = "open"
		}
		_ = rowNullTimestampStrict(r, report, "tasks:"+id, "pinned_at")
		desc := rowNullString(r, "description")
		pinned := rowBoolInt(r, "pinned", "pinned_at")
		sortOrder := rowInt(r, 0, "sort_order")
		createdAt := rowTimestampStrict(r, "", report, "tasks:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "tasks:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.tasks (id, name, description, status, pinned, sort_order, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, desc, status, pinned, sortOrder, createdAt, updatedAt)
		if err != nil {
			return err
		}
		known[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Tasks++
		}
		expected.expectRowInsert("tasks", []string{
			"id", "name", "description", "status", "pinned", "sort_order", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, name, desc, status, pinned, sortOrder, createdAt, updatedAt)
		expected.recordAccounted("tasks")
		return nil
	})
}

func importSessions(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	knownWorkspaces, knownTasks, knownAgents, knownSessions map[string]bool,
	retention retentionPolicy,
	pinnedSessions, prunedSessions map[string]bool,
	expected *reconcileExpectations,
	report *ImportReport,
) error {
	if !legacy.hasTable("sessions") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM sessions`, func(r map[string]any) error {
		expected.recordSource("sessions")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: sessions row has empty id", ErrInvalidLegacyData)
		}

		_, hasCreatedAt := rowHasPresentValue(r, "created_at")
		_, hasUpdatedAt := rowHasPresentValue(r, "updated_at")
		createdAt := rowTimestampStrict(r, "", report, "sessions:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "sessions:"+id, "updated_at")

		// P0-2b & P1-06: Apply RetainDays age window using COALESCE(updated_at, created_at) >= cutoff.
		// Retain pinned sessions AND sessions where BOTH updated_at and created_at are NULL/absent
		// (unknown age must never be misclassified as 1970 and pruned).
		if retention.enabled && !pinnedSessions[id] && (hasCreatedAt || hasUpdatedAt) {
			if effTime, pErr := parseNormalizedTimestampInstant(updatedAt); pErr == nil && effTime.Before(retention.cutoff) {
				prunedSessions[id] = true
				report.Pruned.Sessions++
				expected.recordAccounted("sessions")
				return nil
			}
		}

		// P0-03 & R14-04: Preserve NULL workspace_id directly and keep verbatim FK IDs!
		var wsID sql.NullString
		if rawWS := rowString(r, "workspace_id"); rawWS != "" {
			if knownWorkspaces[rawWS] {
				wsID = sql.NullString{String: rawWS, Valid: true}
			} else {
				report.addWarning(fmt.Sprintf("session %s referenced missing workspace %s; imported as unfiled (NULL workspace_id)", id, rawWS))
			}
		}

		var taskID sql.NullString
		if tid := rowString(r, "task_id"); tid != "" {
			if knownTasks[tid] {
				taskID = sql.NullString{String: tid, Valid: true}
			} else {
				report.addWarning(fmt.Sprintf("session %s referenced missing task %s; cleared task_id", id, tid))
			}
		}
		var agentID sql.NullString
		if aid := rowString(r, "agent_id"); aid != "" {
			if knownAgents[aid] {
				agentID = sql.NullString{String: aid, Valid: true}
			} else {
				report.addWarning(fmt.Sprintf("session %s referenced missing agent %s; cleared agent_id", id, aid))
			}
		}

		executor := rowString(r, "executor")
		if executor == "" {
			executor = "claude"
		}
		status := rowString(r, "status")
		if status == "" {
			status = "idle"
		}
		sessionType := rowString(r, "session_type", "type")
		if sessionType == "" {
			sessionType = "coding"
		}
		forkOrigin := buildForkOriginJSON(r)
		nameVal := rowNullString(r, "name")
		approvalMode := rowNullString(r, "approval_mode")
		modelVal := rowNullString(r, "model")
		thinkingEffort := rowNullString(r, "thinking_effort")
		serviceTier := rowNullString(r, "service_tier")
		nativeSessID := rowNullString(r, "native_session_id")
		wtPath := rowNullString(r, "worktree_path")
		wtBranch := rowNullString(r, "worktree_branch", "branch")
		baseBranch := rowNullString(r, "base_branch")
		wtOutcome := rowNullString(r, "worktree_outcome")
		summaryVal := rowNullString(r, "summary")
		completedAt := rowNullTimestampStrict(r, report, "sessions:"+id, "completed_at")
		if err := validateOptionalStrictJSONColumns(r, "sessions:"+id,
			"proxy_binding_json", "runtime_profile_json", "session_config_json", "executor_config_json",
			"turn_config_json", "fork_origin_json", "turn_config_options_json", "available_actions_json", "usage_json",
		); err != nil {
			return err
		}
		proxyBinding := rowNullString(r, "proxy_binding_json")
		rtProfile := rowNullString(r, "runtime_profile_json")
		sessCfg := rowNullString(r, "session_config_json", "executor_config_json")
		if sessCfg.Valid && strings.TrimSpace(sessCfg.String) != "" {
			if unwrapped, err := json.Marshal(storage.NormalizeExecutorConfigValues(sessCfg.String)); err == nil {
				sessCfg = sql.NullString{String: string(unwrapped), Valid: true}
			}
		}
		turnCfg := rowNullString(r, "turn_config_json")
		activeChan := rowNullString(r, "active_channel")
		pinned := rowBoolInt(r, "pinned", "pinned_at")
		pinnedAt := rowNullTimestampStrict(r, report, "sessions:"+id, "pinned_at")
		archived := rowBoolInt(r, "archived")
		hidden := rowBoolInt(r, "hidden")
		unread := rowBoolInt(r, "unread")
		quiet := rowBoolInt(r, "quiet_for_owner")
		later := rowBoolInt(r, "later", "later_at")
		laterAt := rowNullTimestampStrict(r, report, "sessions:"+id, "later_at")
		remindAt := rowNullTimestampStrict(r, report, "sessions:"+id, "remind_at", "later_remind_at")
		sortOrder := rowInt(r, 0, "sort_order", "workspace_order")
		revision := rowInt(r, 1, "revision", "resource_revision")
		actorKind := rowNullString(r, "created_by_actor_kind")
		actorID := rowNullString(r, "created_by_actor_id")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.sessions (
				id, workspace_id, task_id, agent_id, executor, name, status, session_type,
				approval_mode, model, thinking_effort, service_tier, native_session_id,
				worktree_path, worktree_branch, base_branch, worktree_outcome, summary, completed_at,
				proxy_binding_json, runtime_profile_json, fork_origin_json, session_config_json,
				turn_config_json, active_channel, pinned, pinned_at, archived, hidden, unread,
				quiet_for_owner, later, later_at, remind_at, sort_order, revision,
				created_by_actor_kind, created_by_actor_id, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			id, wsID, taskID, agentID, executor, nameVal, status, sessionType,
			approvalMode, modelVal, thinkingEffort, serviceTier, nativeSessID,
			wtPath, wtBranch, baseBranch, wtOutcome, summaryVal, completedAt,
			proxyBinding, rtProfile, forkOrigin, sessCfg, turnCfg, activeChan,
			pinned, pinnedAt, archived, hidden, unread, quiet, later, laterAt, remindAt,
			sortOrder, revision, actorKind, actorID, createdAt, updatedAt,
		)
		if err != nil {
			return err
		}
		knownSessions[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Sessions++
		}
		expected.expectRowInsert("sessions", []string{
			"id", "workspace_id", "task_id", "agent_id", "executor", "name", "status", "session_type",
			"approval_mode", "model", "thinking_effort", "service_tier", "native_session_id",
			"worktree_path", "worktree_branch", "base_branch", "worktree_outcome", "summary", "completed_at",
			"proxy_binding_json", "runtime_profile_json", "fork_origin_json", "session_config_json",
			"turn_config_json", "active_channel", "pinned", "pinned_at", "archived", "hidden", "unread",
			"quiet_for_owner", "later", "later_at", "remind_at", "sort_order", "revision",
			"created_by_actor_kind", "created_by_actor_id", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, wsID, taskID, agentID, executor, nameVal, status, sessionType,
			approvalMode, modelVal, thinkingEffort, serviceTier, nativeSessID,
			wtPath, wtBranch, baseBranch, wtOutcome, summaryVal, completedAt,
			proxyBinding, rtProfile, forkOrigin, sessCfg, turnCfg, activeChan,
			pinned, pinnedAt, archived, hidden, unread, quiet, later, laterAt, remindAt,
			sortOrder, revision, actorKind, actorID, createdAt, updatedAt,
		)

		// R2-04 & R2-13 & R14-06: Preserve omitted legacy session usage, config revisions, and view metadata losslessly!
		sessMeta := map[string]any{}
		for _, intCol := range []string{
			"context_tokens_used", "context_window_tokens",
			"conversation_input_tokens", "conversation_output_tokens",
			"conversation_cached_input_tokens", "conversation_total_tokens",
			"conversation_usage_complete", "queue_revision",
		} {
			if v := rowNullInt(r, intCol); v.Valid {
				sessMeta[intCol] = v.Int64
			}
		}
		if ts := rowNullTimestampStrict(r, report, "sessions:"+id, "context_usage_updated_at"); ts.Valid {
			sessMeta["context_usage_updated_at"] = ts.String
		}
		if ts := rowNullTimestampStrict(r, report, "sessions:"+id, "last_accessed_at"); ts.Valid {
			sessMeta["last_accessed_at"] = ts.String
		}
		for _, strCol := range []string{
			"turn_config_options_json", "turn_config_revision",
			"available_actions_json", "detected_worktree_path",
			"proxy_plugin_id", "created_by_session_id", "worktree_view_source",
		} {
			if s := rowString(r, strCol); s != "" {
				sessMeta[strCol] = s
			}
		}
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "session", id, sessMeta); err != nil {
			return err
		}
		expected.recordAccounted("sessions")
		return nil
	})
}

// buildForkOriginJSON preserves origin_kind, origin_session_id, origin_turn_id,
// origin_source_turn_id, origin_source_stream_id, and origin_anchor_type losslessly (P0-07, R14-04).
func buildForkOriginJSON(r map[string]any) sql.NullString {
	if existing := rowString(r, "fork_origin_json"); existing != "" {
		return sql.NullString{String: existing, Valid: true}
	}
	kind := rowString(r, "origin_kind")
	srcSess := rowString(r, "origin_session_id", "fork_from_session_id")
	srcStream := rowString(r, "origin_source_stream_id")
	if kind == "" && srcSess == "" && srcStream == "" {
		return sql.NullString{}
	}
	if kind == "" {
		kind = "fork"
	}
	obj := map[string]any{
		"kind":             kind,
		"session_id":       srcSess,
		"turn_id":          rowString(r, "origin_turn_id"),
		"source_turn_id":   rowString(r, "origin_source_turn_id"),
		"source_stream_id": srcStream,
		"anchor_type":      rowString(r, "origin_anchor_type"),
	}
	b, _ := json.Marshal(obj)
	return sql.NullString{String: string(b), Valid: true}
}

const sqlInBatchSize = 200

func sortedMapKeys(m map[string]bool) []string {
	if len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func forEachIDBatch(ids []string, fn func(placeholders string, args []any) error) error {
	for start := 0; start < len(ids); start += sqlInBatchSize {
		end := start + sqlInBatchSize
		if end > len(ids) {
			end = len(ids)
		}
		batch := ids[start:end]
		args := make([]any, len(batch))
		for i, id := range batch {
			args[i] = id
		}
		placeholders := strings.Repeat("?,", len(batch)-1) + "?"
		if err := fn(placeholders, args); err != nil {
			return err
		}
	}
	return nil
}

func countLegacyRowsForSessionBatches(ctx context.Context, legacy *legacyReader, table, sessionCol string, sessionIDs []string) (int, error) {
	total := 0
	err := forEachIDBatch(sessionIDs, func(placeholders string, args []any) error {
		var n int
		q := fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE %s IN (%s)`, table, sessionCol, placeholders)
		if err := legacy.db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
			return err
		}
		total += n
		return nil
	})
	return total, err
}

func stmtIDExists(ctx context.Context, stmt *sql.Stmt, id string) (bool, error) {
	if id == "" {
		return false, nil
	}
	var one int
	err := stmt.QueryRowContext(ctx, id).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func importTurns(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownSessions, knownTurns, prunedSessions, prunedTurns map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("turns") {
		return nil
	}
	retainedCount := 0
	processTurnRow := func(r map[string]any) error {
		expected.recordSource("turns")
		id := rowString(r, "id")
		sessID := rowString(r, "session_id")
		if id == "" {
			return fmt.Errorf("%w: turns row has empty id", ErrInvalidLegacyData)
		}
		if prunedSessions[sessID] {
			prunedTurns[id] = true
			report.Pruned.Turns++
			expected.recordAccounted("turns")
			return nil
		}
		if !knownSessions[sessID] {
			return fmt.Errorf("%w: turns row %q references missing session_id %q", ErrInvalidLegacyData, id, sessID)
		}
		retainedCount++
		turnNum := rowInt(r, 1, "turn_number")
		status := rowString(r, "status")
		if status == "" {
			status = "completed"
		}
		if err := validateOptionalStrictJSONColumns(r, "turns:"+id, "input_json", "error_json"); err != nil {
			return err
		}
		inputJSON := rowString(r, "input_json")
		if inputJSON == "" {
			if summary := rowString(r, "summary"); summary != "" {
				b, _ := json.Marshal([]map[string]string{{"type": "text", "text": summary}})
				inputJSON = string(b)
			} else {
				inputJSON = "[]"
			}
		}
		// P0-07 & R15-07: Merge turn metrics (ops, tokens, duration_ms, summary, tool_request_id) into config_json losslessly!
		cfgJSON, cfgErr := mergeTurnLegacyConfig(rowString(r, "config_json"), r, id)
		if cfgErr != nil {
			return cfgErr
		}
		srcTurnID := rowNullString(r, "source_turn_id")
		stopReason := rowNullString(r, "stop_reason")
		errJSON := rowNullString(r, "error_json")
		createdAt := rowTimestampStrict(r, "", report, "turns:"+id, "created_at")
		startedAt := rowTimestampStrict(r, createdAt, report, "turns:"+id, "started_at", "created_at")
		completedAt := rowNullTimestampStrict(r, report, "turns:"+id, "completed_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.turns (
				id, session_id, turn_number, source_turn_id, status, stop_reason,
				input_json, config_json, error_json, started_at, completed_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, sessID, turnNum, srcTurnID, status, stopReason,
			inputJSON, cfgJSON, errJSON, startedAt, completedAt, createdAt)
		if err != nil {
			return err
		}
		knownTurns[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Turns++
		}
		expected.expectRowInsert("turns", []string{
			"id", "session_id", "turn_number", "source_turn_id", "status", "stop_reason",
			"input_json", "config_json", "error_json", "started_at", "completed_at", "created_at",
		}, "id = ?", []any{id}, n > 0,
			id, sessID, turnNum, srcTurnID, status, stopReason,
			inputJSON, cfgJSON, errJSON, startedAt, completedAt, createdAt)
		expected.recordAccounted("turns")
		return nil
	}

	// P1-04: When sessions are pruned, push session filtering into indexed SQL queries so pruned
	// sessions' turns are never fetched into Go RAM!
	if len(prunedSessions) > 0 {
		var totalTurns int
		if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM turns`).Scan(&totalTurns); err != nil {
			return err
		}
		prunedCount, err := countLegacyRowsForSessionBatches(ctx, legacy, "turns", "session_id", sortedMapKeys(prunedSessions))
		if err != nil {
			return err
		}
		if err := forEachIDBatch(sortedMapKeys(knownSessions), func(placeholders string, args []any) error {
			q := fmt.Sprintf(`SELECT * FROM turns WHERE session_id IN (%s) ORDER BY session_id ASC, turn_number ASC, rowid ASC`, placeholders)
			return legacy.streamRows(ctx, q, processTurnRow, args...)
		}); err != nil {
			return err
		}
		if retainedCount+prunedCount != totalTurns {
			return fmt.Errorf("%w: turns contains %d row(s) referencing missing session_id", ErrInvalidLegacyData, totalTurns-retainedCount-prunedCount)
		}
		report.Pruned.Turns += prunedCount
		expected.addSourceCount("turns", prunedCount)
		expected.addAccountedCount("turns", prunedCount)
		return nil
	}

	return legacy.streamRows(ctx, `SELECT * FROM turns ORDER BY session_id ASC, turn_number ASC, rowid ASC`, processTurnRow)
}

func mergeTurnLegacyConfig(rawCfg string, r map[string]any, turnID string) (string, error) {
	obj, err := decodeOptionalStrictJSONObject(r, "turns:"+turnID+".config_json", "config_json")
	if err != nil {
		return "", err
	}
	metrics := map[string]any{}
	for _, intCol := range []string{"ops", "tokens", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "duration_ms"} {
		if v := rowNullInt(r, intCol); v.Valid {
			metrics[intCol] = v.Int64
		}
	}
	if rawCost, ok := r["cost_usd"]; ok && rawCost != nil {
		metrics["cost_usd"] = rawCost
	}
	if s := rowString(r, "summary"); s != "" {
		metrics["summary"] = s
	}
	if tr := rowString(r, "tool_request_id"); tr != "" {
		metrics["tool_request_id"] = tr
	}
	if len(metrics) > 0 {
		obj["_legacy_metrics"] = metrics
	}
	if len(obj) == 0 {
		return "{}", nil
	}
	b, err := json.Marshal(obj)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// importEventsAndArtifacts streams events and Event Storage v3 artifacts/chunks/links without
// buffering BLOBs or event ID maps in memory, pushing retention filtering into indexed SQL queries
// so pruned sessions' events and artifact chunks are never fetched into Go RAM (P1-11, P0-2b, P0-2c, P1-04, P0-01).
func importEventsAndArtifacts(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	knownSessions, knownTurns, prunedSessions, prunedTurns map[string]bool,
	emitProgress func(stage, detail string),
	expected *reconcileExpectations,
	report *ImportReport,
) (srcEvents int, srcChunkBytes int64, err error) {
	hb := newProgressHeartbeat(emitProgress)

	checkTargetEventStmt, err := tx.PrepareContext(ctx, `SELECT 1 FROM main.events WHERE id = ?`)
	if err != nil {
		return 0, 0, fmt.Errorf("importer: prepare event lookup stmt: %w", err)
	}
	defer checkTargetEventStmt.Close()

	checkTargetArtifactStmt, err := tx.PrepareContext(ctx, `SELECT 1 FROM main.event_artifacts WHERE id = ?`)
	if err != nil {
		return 0, 0, fmt.Errorf("importer: prepare artifact lookup stmt: %w", err)
	}
	defer checkTargetArtifactStmt.Close()

	retainedSessionIDs := sortedMapKeys(knownSessions)
	prunedSessionIDs := sortedMapKeys(prunedSessions)

	if legacy.hasTable("events") {
		hasSeq := legacy.hasColumn("events", "sequence")
		orderBy := "ORDER BY session_id ASC, rowid ASC"
		if hasSeq {
			// Reserve explicit positive sequences before assigning any missing or non-positive ones.
			orderBy = `ORDER BY session_id ASC,
				CASE WHEN CAST(sequence AS INTEGER) > 0 THEN CAST(sequence AS INTEGER) END ASC NULLS LAST,
				rowid ASC`
		}
		// Track max sequence per session to fill unassigned sequences in pre-v3 or mixed DBs;
		// explicit positive legacy sequences (including gaps like 1, 5, 10) are preserved verbatim (P1-11)!
		maxSeq := map[string]int64{}
		retainedEventCount := 0
		processEventRow := func(r map[string]any) error {
			expected.recordSource("events")
			id := rowString(r, "id")
			sessID := rowString(r, "session_id")
			turnID := rowString(r, "turn_id")
			if id == "" {
				return fmt.Errorf("%w: events row has empty id", ErrInvalidLegacyData)
			}
			if prunedSessions[sessID] || prunedTurns[turnID] {
				report.Pruned.Events++
				expected.recordAccounted("events")
				return nil
			}
			// R14-04: Count retained source records BEFORE validation and preserve verbatim IDs!
			srcEvents++
			retainedEventCount++
			if !knownSessions[sessID] || !knownTurns[turnID] {
				return fmt.Errorf("%w: events row %q has empty id or missing session/turn (%q, %q)", ErrInvalidLegacyData, id, sessID, turnID)
			}

			var seq int64
			if rawSeq := rowNullInt(r, "sequence"); rawSeq.Valid && rawSeq.Int64 > 0 {
				seq = rawSeq.Int64
				if seq > maxSeq[sessID] {
					maxSeq[sessID] = seq
				}
			} else {
				if maxSeq[sessID] == math.MaxInt64 {
					return fmt.Errorf("%w: no remaining event sequence for session %q", ErrInvalidLegacyData, sessID)
				}
				maxSeq[sessID]++
				seq = maxSeq[sessID]
			}

			if err := validateOptionalStrictJSONColumns(r, "events:"+id, "data"); err != nil {
				return err
			}
			data := rowString(r, "data")
			if data == "" {
				data = "{}"
			}
			callID := rowString(r, "call_id")
			evType := rowString(r, "type")
			createdAt := rowTimestampStrict(r, "", report, "events:"+id, "created_at")

			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`, id, sessID, turnID, callID, evType, data, seq, createdAt)
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.Events++
			}
			expected.recordEventPayloadBytes(len(data))
			expected.expectRowInsert("events", []string{
				"id", "session_id", "turn_id", "call_id", "type", "data", "sequence", "created_at",
			}, "id = ?", []any{id}, n > 0,
				id, sessID, turnID, callID, evType, data, seq, createdAt)
			expected.recordAccounted("events")
			if hb != nil && retainedEventCount%2000 == 0 {
				hb.maybeEmit("importing events", func() string {
					return fmt.Sprintf("migrated %d events", retainedEventCount)
				})
			}
			return nil
		}

		if len(prunedSessions) > 0 {
			var totalEvents int
			if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM events`).Scan(&totalEvents); err != nil {
				return 0, 0, fmt.Errorf("importer: count events: %w", err)
			}
			prunedEventCount, err := countLegacyRowsForSessionBatches(ctx, legacy, "events", "session_id", prunedSessionIDs)
			if err != nil {
				return 0, 0, fmt.Errorf("importer: count pruned events: %w", err)
			}
			if err := forEachIDBatch(retainedSessionIDs, func(placeholders string, args []any) error {
				q := fmt.Sprintf(`SELECT * FROM events WHERE session_id IN (%s) %s`, placeholders, orderBy)
				return legacy.streamRows(ctx, q, processEventRow, args...)
			}); err != nil {
				return 0, 0, fmt.Errorf("importer: read retained events: %w", err)
			}
			if retainedEventCount+prunedEventCount != totalEvents {
				return 0, 0, fmt.Errorf("%w: events contains %d row(s) referencing missing session_id", ErrInvalidLegacyData, totalEvents-retainedEventCount-prunedEventCount)
			}
			report.Pruned.Events += prunedEventCount
			expected.addSourceCount("events", prunedEventCount)
			expected.addAccountedCount("events", prunedEventCount)
		} else {
			err = legacy.streamRows(ctx, `SELECT * FROM events `+orderBy, processEventRow)
			if err != nil {
				return 0, 0, fmt.Errorf("importer: read events: %w", err)
			}
		}
	}

	processArtifactRow := func(r map[string]any) error {
		expected.recordSource("event_artifacts")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: event_artifacts row has empty id", ErrInvalidLegacyData)
		}
		mimeType := rowString(r, "mime_type")
		format := rowString(r, "format")
		encoding := rowString(r, "encoding")
		byteLen := rowInt(r, 0, "byte_length")
		storedSize := rowInt(r, 0, "stored_size")
		chunkCount := rowInt(r, 1, "chunk_count")
		createdAt := rowTimestampStrict(r, "", report, "event_artifacts:"+id, "created_at")
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.event_artifacts (
				id, mime_type, format, encoding, byte_length, stored_size, chunk_count, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, id, mimeType, format, encoding, byteLen, storedSize, chunkCount, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.EventArtifacts++
		}
		expected.expectRowInsert("event_artifacts", []string{
			"id", "mime_type", "format", "encoding", "byte_length", "stored_size", "chunk_count", "created_at",
		}, "id = ?", []any{id}, n > 0,
			id, mimeType, format, encoding, byteLen, storedSize, chunkCount, createdAt)
		expected.recordAccounted("event_artifacts")
		return nil
	}

	chunkCountProcessed := 0
	processChunkRow := func(r map[string]any) error {
		expected.recordSource("event_artifact_chunks")
		artID := rowString(r, "artifact_id")
		okArt, chkErr := stmtIDExists(ctx, checkTargetArtifactStmt, artID)
		if chkErr != nil {
			return chkErr
		}
		if artID == "" || !okArt {
			return fmt.Errorf("%w: event_artifact_chunks references missing artifact_id %q", ErrInvalidLegacyData, artID)
		}
		blob := rowBytes(r, "data")
		chunkIdx := rowInt(r, 0, "chunk_index")
		srcChunkBytes += int64(len(blob))
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.event_artifact_chunks (artifact_id, chunk_index, data)
			VALUES (?, ?, ?)
		`, artID, chunkIdx, blob)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.EventArtifactChunks++
		}
		expected.expectChunkInsert(artID, chunkIdx, blob, n > 0)
		expected.recordAccounted("event_artifact_chunks")
		chunkCountProcessed++
		if hb != nil && chunkCountProcessed%500 == 0 {
			hb.maybeEmit("importing artifacts", func() string {
				return fmt.Sprintf("migrated %d artifact chunks (%d MiB)", chunkCountProcessed, srcChunkBytes/(1024*1024))
			})
		}
		return nil
	}

	processLinkRow := func(r map[string]any) error {
		expected.recordSource("event_artifact_links")
		evID := rowString(r, "event_id")
		artID := rowString(r, "artifact_id")
		path := rowString(r, "path")
		okEv, evErr := stmtIDExists(ctx, checkTargetEventStmt, evID)
		if evErr != nil {
			return evErr
		}
		okArt, artErr := stmtIDExists(ctx, checkTargetArtifactStmt, artID)
		if artErr != nil {
			return artErr
		}
		if evID == "" || artID == "" || !okEv || !okArt {
			return fmt.Errorf("%w: event_artifact_links references missing event/artifact (%q, %q)", ErrInvalidLegacyData, evID, artID)
		}
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.event_artifact_links (event_id, artifact_id, path)
			VALUES (?, ?, ?)
		`, evID, artID, path)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.EventArtifactLinks++
		}
		expected.expectRowInsert("event_artifact_links", []string{"event_id", "artifact_id", "path"},
			"event_id = ? AND artifact_id = ? AND path = ?", []any{evID, artID, path}, n > 0,
			evID, artID, path)
		expected.recordAccounted("event_artifact_links")
		return nil
	}

	// P1-04: When sessions were pruned and event_artifact_links exists, classify retained artifacts
	// via indexed SQL JOINs on retained session_ids so pruned artifact metadata & BLOB chunks are
	// never fetched or buffered in Go RAM!
	if len(prunedSessions) > 0 && legacy.hasTable("event_artifact_links") && legacy.hasTable("events") {
		retainedArtSet := map[string]bool{}
		if err := forEachIDBatch(retainedSessionIDs, func(placeholders string, args []any) error {
			q := fmt.Sprintf(`
				SELECT DISTINCT l.artifact_id
				FROM event_artifact_links l
				JOIN events e ON e.id = l.event_id
				WHERE e.session_id IN (%s)
			`, placeholders)
			rows, qErr := legacy.db.QueryContext(ctx, q, args...)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()
			for rows.Next() {
				var artID sql.NullString
				if sErr := rows.Scan(&artID); sErr != nil {
					return sErr
				}
				if artID.Valid && artID.String != "" {
					retainedArtSet[artID.String] = true
				}
			}
			return rows.Err()
		}); err != nil {
			return 0, 0, fmt.Errorf("importer: classify retained artifacts: %w", err)
		}
		if legacy.hasTable("event_artifacts") {
			rows, qErr := legacy.db.QueryContext(ctx, `
				SELECT a.id FROM event_artifacts a
				WHERE NOT EXISTS (SELECT 1 FROM event_artifact_links l WHERE l.artifact_id = a.id)
			`)
			if qErr != nil {
				return 0, 0, fmt.Errorf("importer: classify unlinked artifacts: %w", qErr)
			}
			for rows.Next() {
				var artID sql.NullString
				if sErr := rows.Scan(&artID); sErr != nil {
					_ = rows.Close()
					return 0, 0, sErr
				}
				if artID.Valid && artID.String != "" {
					retainedArtSet[artID.String] = true
				}
			}
			if iterErr := rows.Err(); iterErr != nil {
				_ = rows.Close()
				return 0, 0, iterErr
			}
			_ = rows.Close()
		}
		retainedArtIDs := sortedMapKeys(retainedArtSet)

		if legacy.hasTable("event_artifacts") {
			var emptyArtIDs, totalArtifacts int
			if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id IS NULL OR id = ''`).Scan(&emptyArtIDs); err != nil {
				return 0, 0, err
			}
			if emptyArtIDs > 0 {
				return 0, 0, fmt.Errorf("%w: event_artifacts contains %d row(s) with empty id", ErrInvalidLegacyData, emptyArtIDs)
			}
			if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts`).Scan(&totalArtifacts); err != nil {
				return 0, 0, err
			}
			retainedArtCount := 0
			if err := forEachIDBatch(retainedArtIDs, func(placeholders string, args []any) error {
				q := fmt.Sprintf(`SELECT * FROM event_artifacts WHERE id IN (%s)`, placeholders)
				return legacy.streamRows(ctx, q, func(r map[string]any) error {
					retainedArtCount++
					return processArtifactRow(r)
				}, args...)
			}); err != nil {
				return 0, 0, fmt.Errorf("importer: read retained event_artifacts: %w", err)
			}
			prunedArtCount := totalArtifacts - retainedArtCount
			report.Pruned.EventArtifacts += prunedArtCount
			expected.addSourceCount("event_artifacts", prunedArtCount)
			expected.addAccountedCount("event_artifacts", prunedArtCount)
		}

		if legacy.hasTable("event_artifact_chunks") {
			var orphanChunks, totalChunks int
			if legacy.hasTable("event_artifacts") {
				if err := legacy.db.QueryRowContext(ctx, `
					SELECT COUNT(*) FROM event_artifact_chunks c
					WHERE c.artifact_id IS NULL OR c.artifact_id = ''
					   OR NOT EXISTS (SELECT 1 FROM event_artifacts a WHERE a.id = c.artifact_id)
				`).Scan(&orphanChunks); err != nil {
					return 0, 0, err
				}
				if orphanChunks > 0 {
					return 0, 0, fmt.Errorf("%w: event_artifact_chunks contains %d orphan chunk(s)", ErrInvalidLegacyData, orphanChunks)
				}
			}
			if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifact_chunks`).Scan(&totalChunks); err != nil {
				return 0, 0, err
			}
			retainedChunkCount := 0
			if err := forEachIDBatch(retainedArtIDs, func(placeholders string, args []any) error {
				q := fmt.Sprintf(`SELECT artifact_id, chunk_index, data FROM event_artifact_chunks WHERE artifact_id IN (%s) ORDER BY artifact_id ASC, chunk_index ASC`, placeholders)
				return legacy.streamRows(ctx, q, func(r map[string]any) error {
					retainedChunkCount++
					return processChunkRow(r)
				}, args...)
			}); err != nil {
				return 0, 0, fmt.Errorf("importer: read retained event_artifact_chunks: %w", err)
			}
			prunedChunkCount := totalChunks - retainedChunkCount
			report.Pruned.EventArtifactChunks += prunedChunkCount
			expected.addSourceCount("event_artifact_chunks", prunedChunkCount)
			expected.addAccountedCount("event_artifact_chunks", prunedChunkCount)
		}

		var totalLinks int
		if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifact_links`).Scan(&totalLinks); err != nil {
			return 0, 0, err
		}
		prunedLinkCount := 0
		if err := forEachIDBatch(prunedSessionIDs, func(placeholders string, args []any) error {
			var n int
			q := fmt.Sprintf(`
				SELECT COUNT(*) FROM event_artifact_links l
				JOIN events e ON e.id = l.event_id
				WHERE e.session_id IN (%s)
			`, placeholders)
			if err := legacy.db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
				return err
			}
			prunedLinkCount += n
			return nil
		}); err != nil {
			return 0, 0, fmt.Errorf("importer: count pruned event_artifact_links: %w", err)
		}
		retainedLinkCount := 0
		if err := forEachIDBatch(retainedSessionIDs, func(placeholders string, args []any) error {
			q := fmt.Sprintf(`
				SELECT l.* FROM event_artifact_links l
				JOIN events e ON e.id = l.event_id
				WHERE e.session_id IN (%s)
			`, placeholders)
			return legacy.streamRows(ctx, q, func(r map[string]any) error {
				retainedLinkCount++
				return processLinkRow(r)
			}, args...)
		}); err != nil {
			return 0, 0, fmt.Errorf("importer: read retained event_artifact_links: %w", err)
		}
		if retainedLinkCount+prunedLinkCount != totalLinks {
			return 0, 0, fmt.Errorf("%w: event_artifact_links contains %d row(s) referencing missing event", ErrInvalidLegacyData, totalLinks-retainedLinkCount-prunedLinkCount)
		}
		report.Pruned.EventArtifactLinks += prunedLinkCount
		expected.addSourceCount("event_artifact_links", prunedLinkCount)
		expected.addAccountedCount("event_artifact_links", prunedLinkCount)
		return srcEvents, srcChunkBytes, nil
	}

	if legacy.hasTable("event_artifacts") {
		if err = legacy.streamRows(ctx, `SELECT * FROM event_artifacts`, processArtifactRow); err != nil {
			return 0, 0, fmt.Errorf("importer: read event_artifacts: %w", err)
		}
	}
	if legacy.hasTable("event_artifact_chunks") {
		if err = legacy.streamRows(ctx, `SELECT artifact_id, chunk_index, data FROM event_artifact_chunks ORDER BY artifact_id ASC, chunk_index ASC`, processChunkRow); err != nil {
			return 0, 0, fmt.Errorf("importer: read event_artifact_chunks: %w", err)
		}
	}
	if legacy.hasTable("event_artifact_links") {
		if err = legacy.streamRows(ctx, `SELECT * FROM event_artifact_links`, processLinkRow); err != nil {
			return 0, 0, fmt.Errorf("importer: read event_artifact_links: %w", err)
		}
	}
	return srcEvents, srcChunkBytes, nil
}

func importQueueEntries(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownSessions, prunedSessions map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("queue_entries") {
		return nil
	}
	idx := 0
	retainedCount := 0
	processQueueRow := func(r map[string]any) error {
		expected.recordSource("queue_entries")
		id := rowString(r, "id")
		sessID := rowString(r, "session_id")
		if id == "" {
			return fmt.Errorf("%w: queue_entries row has empty id", ErrInvalidLegacyData)
		}
		if prunedSessions[sessID] {
			report.Pruned.QueueEntries++
			expected.recordAccounted("queue_entries")
			return nil
		}
		if !knownSessions[sessID] {
			return fmt.Errorf("%w: queue_entries row %q references missing session_id %q", ErrInvalidLegacyData, id, sessID)
		}
		retainedCount++
		pos := rowInt(r, idx, "position", "sort_order")
		idx++
		txt := rowString(r, "text")
		if err := validateOptionalStrictJSONColumns(r, "queue_entries:"+id, "items_json", "context_items_json", "composer_document_json"); err != nil {
			return err
		}
		itemsJSON := rowNullString(r, "items_json")
		ctxItemsJSON := rowNullString(r, "context_items_json")
		compDocJSON := rowNullString(r, "composer_document_json")
		transID := rowNullString(r, "translation_id")
		createdAt := rowTimestampStrict(r, "", report, "queue_entries:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "queue_entries:"+id, "updated_at")
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.queue_entries (
				id, session_id, position, text, items_json, context_items_json,
				composer_document_json, translation_id, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, sessID, pos, txt, itemsJSON, ctxItemsJSON, compDocJSON, transID, createdAt, updatedAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.QueueEntries++
		}
		expected.expectRowInsert("queue_entries", []string{
			"id", "session_id", "position", "text", "items_json", "context_items_json",
			"composer_document_json", "translation_id", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, sessID, pos, txt, itemsJSON, ctxItemsJSON, compDocJSON, transID, createdAt, updatedAt)
		// P0-07 & R14-06: Preserve legacy tool_request_id on queue entry with exact reconciliation!
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "queue_entry", id, map[string]any{
			"tool_request_id": rowString(r, "tool_request_id"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("queue_entries")
		return nil
	}

	if len(prunedSessions) > 0 {
		var totalRows int
		if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries`).Scan(&totalRows); err != nil {
			return err
		}
		prunedCount, err := countLegacyRowsForSessionBatches(ctx, legacy, "queue_entries", "session_id", sortedMapKeys(prunedSessions))
		if err != nil {
			return err
		}
		if err := forEachIDBatch(sortedMapKeys(knownSessions), func(placeholders string, args []any) error {
			q := fmt.Sprintf(`SELECT * FROM queue_entries WHERE session_id IN (%s) ORDER BY session_id ASC, rowid ASC`, placeholders)
			return legacy.streamRows(ctx, q, processQueueRow, args...)
		}); err != nil {
			return err
		}
		if retainedCount+prunedCount != totalRows {
			return fmt.Errorf("%w: queue_entries contains %d row(s) referencing missing session_id", ErrInvalidLegacyData, totalRows-retainedCount-prunedCount)
		}
		report.Pruned.QueueEntries += prunedCount
		expected.addSourceCount("queue_entries", prunedCount)
		expected.addAccountedCount("queue_entries", prunedCount)
		return nil
	}

	return legacy.streamRows(ctx, `SELECT * FROM queue_entries ORDER BY session_id ASC, rowid ASC`, processQueueRow)
}

// importProxyInteractions preserves session-scoped composite identity via injective JSON tuple encoding
// so two sessions sharing identical interaction_id NEVER collide or silently drop (P0-04, P0-2b, R14-05).
func importProxyInteractions(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	knownSessions, knownTurns, prunedSessions map[string]bool,
	expected *reconcileExpectations,
	report *ImportReport,
) (int, map[string]string, error) {
	idMap := map[string]string{} // encodeCompositeKey(sessionID, rawInteractionID) -> compositeID
	if !legacy.hasTable("proxy_interactions") {
		return 0, idMap, nil
	}
	srcCount := 0
	processInterRow := func(r map[string]any) error {
		expected.recordSource("proxy_interactions")
		rawID := rowString(r, "interaction_id", "id")
		sessID := rowString(r, "session_id")
		if rawID == "" {
			return fmt.Errorf("%w: proxy_interactions row has empty id", ErrInvalidLegacyData)
		}
		if prunedSessions[sessID] {
			report.Pruned.ProxyInteractions++
			expected.recordAccounted("proxy_interactions")
			return nil
		}
		srcCount++
		if !knownSessions[sessID] {
			return fmt.Errorf("%w: proxy_interactions row %q references missing session_id %q", ErrInvalidLegacyData, rawID, sessID)
		}
		compositeID := encodeCompositeKey(sessID, rawID)
		idMap[compositeID] = compositeID

		var turnID sql.NullString
		if tid := rowString(r, "turn_id"); tid != "" && knownTurns[tid] {
			turnID = sql.NullString{String: tid, Valid: true}
		}
		category := rowString(r, "category")
		if category == "" {
			category = "approval"
		}
		status := rowString(r, "status", "outcome")
		if status == "" {
			status = "resolved"
		}
		subjMeta, _ := json.Marshal(map[string]any{
			"legacy_interaction_id": rawID,
			"response_id":           rowString(r, "response_id"),
		})
		desc := rowString(r, "description")
		decision := rowNullString(r, "decision", "action_id")
		if err := validateOptionalStrictJSONColumns(r, "proxy_interactions:"+compositeID, "answers_json", "values_json", "subject_json"); err != nil {
			return err
		}
		answers := rowNullString(r, "answers_json", "values_json")
		resolvedAt := rowNullTimestampStrict(r, report, "proxy_interactions:"+compositeID, "resolved_at")
		rev := rowInt(r, 1, "revision", "resource_revision")
		createdAt := rowTimestampStrict(r, "", report, "proxy_interactions:"+compositeID, "created_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.proxy_interactions (
				id, session_id, turn_id, category, description, subject_json, status, decision,
				answers_json, resolved_at, revision, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, compositeID, sessID, turnID, category, desc, string(subjMeta), status,
			decision, answers, resolvedAt, rev, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.ProxyInteractions++
		}
		expected.expectRowInsert("proxy_interactions", []string{
			"id", "session_id", "turn_id", "category", "description", "subject_json", "status", "decision",
			"answers_json", "resolved_at", "revision", "created_at",
		}, "id = ?", []any{compositeID}, n > 0,
			compositeID, sessID, turnID, category, desc, string(subjMeta), status,
			decision, answers, resolvedAt, rev, createdAt)
		expected.recordAccounted("proxy_interactions")
		return nil
	}

	if len(prunedSessions) > 0 {
		var totalRows int
		if err := legacy.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM proxy_interactions`).Scan(&totalRows); err != nil {
			return 0, nil, err
		}
		prunedCount, err := countLegacyRowsForSessionBatches(ctx, legacy, "proxy_interactions", "session_id", sortedMapKeys(prunedSessions))
		if err != nil {
			return 0, nil, err
		}
		if err := forEachIDBatch(sortedMapKeys(knownSessions), func(placeholders string, args []any) error {
			q := fmt.Sprintf(`SELECT * FROM proxy_interactions WHERE session_id IN (%s)`, placeholders)
			return legacy.streamRows(ctx, q, processInterRow, args...)
		}); err != nil {
			return 0, nil, err
		}
		if srcCount+prunedCount != totalRows {
			return 0, nil, fmt.Errorf("%w: proxy_interactions contains %d row(s) referencing missing session_id", ErrInvalidLegacyData, totalRows-srcCount-prunedCount)
		}
		report.Pruned.ProxyInteractions += prunedCount
		expected.addSourceCount("proxy_interactions", prunedCount)
		expected.addAccountedCount("proxy_interactions", prunedCount)
		return srcCount, idMap, nil
	}

	err := legacy.streamRows(ctx, `SELECT * FROM proxy_interactions`, processInterRow)
	return srcCount, idMap, err
}

func importSchedules(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownSessions, knownSchedules map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("schedules") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM schedules`, func(r map[string]any) error {
		expected.recordSource("schedules")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: schedules row has empty id", ErrInvalidLegacyData)
		}
		var ctrlSess sql.NullString
		if cs := rowString(r, "control_session_id"); cs != "" && knownSessions[cs] {
			ctrlSess = sql.NullString{String: cs, Valid: true}
		}
		targetKind := rowString(r, "target_kind")
		if targetKind == "" {
			targetKind = "session"
		}
		targetID := rowString(r, "target_id", "control_session_id")
		if err := validateOptionalStrictJSONColumns(r, "schedules:"+id, "trigger_json"); err != nil {
			return err
		}
		triggerJSON := rowString(r, "trigger_json")
		if triggerJSON == "" {
			triggerJSON = "{}"
		}
		tz := rowString(r, "timezone")
		if tz == "" {
			tz = "UTC"
		}
		misfire := rowString(r, "misfire_policy")
		if misfire == "" {
			misfire = "skip"
		}
		status := rowString(r, "status")
		if status == "" {
			status = "active"
		}
		name := rowString(r, "name")
		prompt := rowString(r, "prompt")
		rev := rowInt(r, 1, "revision")
		nextRunAt := rowNullTimestampStrict(r, report, "schedules:"+id, "next_run_at")
		lastRunAt := rowNullTimestampStrict(r, report, "schedules:"+id, "last_run_at")
		archivedAt := rowNullTimestampStrict(r, report, "schedules:"+id, "archived_at")
		createdAt := rowTimestampStrict(r, "", report, "schedules:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "schedules:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.schedules (
				id, control_session_id, target_kind, target_id, name, prompt, trigger_json,
				timezone, misfire_policy, status, revision, next_run_at, last_run_at,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, ctrlSess, targetKind, targetID, name, prompt,
			triggerJSON, tz, misfire, status, rev, nextRunAt, lastRunAt, createdAt, updatedAt)
		if err != nil {
			return err
		}
		knownSchedules[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.Schedules++
		}
		expected.expectRowInsert("schedules", []string{
			"id", "control_session_id", "target_kind", "target_id", "name", "prompt", "trigger_json",
			"timezone", "misfire_policy", "status", "revision", "next_run_at", "last_run_at",
			"created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, ctrlSess, targetKind, targetID, name, prompt,
			triggerJSON, tz, misfire, status, rev, nextRunAt, lastRunAt, createdAt, updatedAt)
		// P0-07 & R2-13 & R14-06: Preserve schedule execution & provenance metadata losslessly.
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "schedule", id, map[string]any{
			"status_reason":    rowString(r, "status_reason"),
			"trigger_kind":     rowString(r, "trigger_kind"),
			"overlap_policy":   rowString(r, "overlap_policy"),
			"creator_kind":     rowString(r, "creator_kind"),
			"creator_actor_id": rowString(r, "creator_actor_id"),
			"archived_at":      archivedAt.String,
		}); err != nil {
			return err
		}
		expected.recordAccounted("schedules")
		return nil
	})
}

// Older tables can omit created_at. Keep copy planning and projection in the same order.
func (l *legacyReader) creationOrder(table string) string {
	if l.hasColumn(table, "created_at") {
		return " ORDER BY created_at ASC, rowid ASC"
	}
	return " ORDER BY rowid ASC"
}

func importScheduleRuns(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownSchedules map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("schedule_runs") {
		return nil
	}
	query := `SELECT * FROM schedule_runs`
	if legacy.hasColumn("schedule_runs", "created_at") {
		query += " ORDER BY created_at ASC"
	}
	return legacy.streamRows(ctx, query, func(r map[string]any) error {
		expected.recordSource("schedule_runs")
		id := rowString(r, "id")
		schedID := rowString(r, "schedule_id")
		if id == "" || !knownSchedules[schedID] {
			return fmt.Errorf("%w: schedule_runs row %q references missing schedule_id %q", ErrInvalidLegacyData, id, schedID)
		}
		status := rowString(r, "status")
		if status == "" {
			status = "completed"
		}
		createdAt := rowTimestampStrict(r, "", report, "schedule_runs:"+id, "created_at")
		schedFor := rowTimestampStrict(r, createdAt, report, "schedule_runs:"+id, "scheduled_for")
		startedAt := rowNullTimestampStrict(r, report, "schedule_runs:"+id, "started_at")
		finishedAt := rowNullTimestampStrict(r, report, "schedule_runs:"+id, "finished_at")
		missedFrom := rowNullTimestampStrict(r, report, "schedule_runs:"+id, "missed_from")
		missedUntil := rowNullTimestampStrict(r, report, "schedule_runs:"+id, "missed_until")
		deliveryID := rowNullString(r, "delivery_id", "turn_id")
		errMsg := rowNullString(r, "error", "error_message")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.schedule_runs (
				id, schedule_id, status, scheduled_for, started_at, finished_at, delivery_id, error, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, schedID, status, schedFor, startedAt, finishedAt, deliveryID, errMsg, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.ScheduleRuns++
		}
		expected.expectRowInsert("schedule_runs", []string{
			"id", "schedule_id", "status", "scheduled_for", "started_at", "finished_at", "delivery_id", "error", "created_at",
		}, "id = ?", []any{id}, n > 0,
			id, schedID, status, schedFor, startedAt, finishedAt, deliveryID, errMsg, createdAt)
		// P0-07 & R2-13 & R14-06 & R18-06: Preserve schedule run execution metadata losslessly.
		if err := validateOptionalStrictJSONColumns(r, "schedule_runs:"+id, "fork_anchor_json", "resolved_config_json"); err != nil {
			return err
		}
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "schedule_run", id, map[string]any{
			"trigger_kind":         rowString(r, "trigger_kind"),
			"execution_mode":       rowString(r, "execution_mode"),
			"target_session_id":    rowString(r, "target_session_id"),
			"fork_anchor_json":     rowString(r, "fork_anchor_json"),
			"missed_count":         rowInt(r, 0, "missed_count"),
			"missed_from":          missedFrom.String,
			"missed_until":         missedUntil.String,
			"resolved_config_json": rowString(r, "resolved_config_json"),
			"summary":              rowString(r, "summary"),
			"error_code":           rowString(r, "error_code"),
			"dispatch_phase":       rowString(r, "dispatch_phase"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("schedule_runs")
		return nil
	})
}

func importScheduleConfirmations(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownSchedules, knownSessions map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("schedule_confirmations") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM schedule_confirmations`, func(r map[string]any) error {
		expected.recordSource("schedule_confirmations")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: schedule_confirmations row has empty id", ErrInvalidLegacyData)
		}
		var schedID, ctrlSess sql.NullString
		if sid := rowString(r, "schedule_id"); sid != "" && knownSchedules[sid] {
			schedID = sql.NullString{String: sid, Valid: true}
		}
		if cs := rowString(r, "control_session_id"); cs != "" && knownSessions[cs] {
			ctrlSess = sql.NullString{String: cs, Valid: true}
		}
		if err := validateOptionalStrictJSONColumns(r, "schedule_confirmations:"+id, "payload_json"); err != nil {
			return err
		}
		payload := rowString(r, "payload_json")
		if payload == "" {
			payload = "{}"
		}
		status := rowString(r, "status")
		decision := rowNullString(r, "decision")
		resolvedAt := rowNullTimestampStrict(r, report, "schedule_confirmations:"+id, "resolved_at")
		createdAt := rowTimestampStrict(r, "", report, "schedule_confirmations:"+id, "created_at")
		expiresAt := rowTimestampStrict(r, createdAt, report, "schedule_confirmations:"+id, "expires_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.schedule_confirmations (
				id, schedule_id, control_session_id, payload_json, status, decision, resolved_at, expires_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, schedID, ctrlSess, payload, status, decision, resolvedAt, expiresAt, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.ScheduleConfirmations++
		}
		expected.expectRowInsert("schedule_confirmations", []string{
			"id", "schedule_id", "control_session_id", "payload_json", "status", "decision", "resolved_at", "expires_at", "created_at",
		}, "id = ?", []any{id}, n > 0,
			id, schedID, ctrlSess, payload, status, decision, resolvedAt, expiresAt, createdAt)
		expected.recordAccounted("schedule_confirmations")
		return nil
	})
}

func importPABots(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	knownAgents, knownSessions, knownBots map[string]bool,
	expected *reconcileExpectations,
	report *ImportReport,
) ([]importedBotInfo, error) {
	if !legacy.hasTable("pa_bots") {
		return nil, nil
	}
	var bots []importedBotInfo
	seenBotIDs := map[string]bool{}
	err := legacy.streamRows(ctx, `SELECT * FROM pa_bots`, func(r map[string]any) error {
		expected.recordSource("pa_bots")
		// R14-03 & R14-04: Preserve exact verbatim bot IDs (never TrimSpace) and reject empty/duplicate IDs!
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: pa_bots row has empty id", ErrInvalidLegacyData)
		}
		if seenBotIDs[id] {
			return fmt.Errorf("%w: duplicate pa_bots id %q", ErrInvalidLegacyData, id)
		}
		seenBotIDs[id] = true
		name := rowString(r, "name")
		if name == "" {
			name = id
		}
		var agentID, sessID sql.NullString
		if aid := rowString(r, "agent_id"); aid != "" && knownAgents[aid] {
			agentID = sql.NullString{String: aid, Valid: true}
		}
		if sid := rowString(r, "session_id"); sid != "" && knownSessions[sid] {
			sessID = sql.NullString{String: sid, Valid: true}
		}
		if err := validateOptionalStrictJSONColumns(r, "pa_bots:"+id, "look_json"); err != nil {
			return err
		}
		lookJSON := rowNullString(r, "look_json")
		if !lookJSON.Valid {
			icon := rowString(r, "icon")
			color := rowString(r, "color")
			if icon != "" || color != "" {
				b, _ := json.Marshal(map[string]string{"icon": icon, "color": color})
				lookJSON = sql.NullString{String: string(b), Valid: true}
			}
		}
		_ = rowNullTimestampStrict(r, report, "pa_bots:"+id, "paused_at")
		instructions := rowString(r, "instructions")
		paused := rowBoolInt(r, "paused", "paused_at")
		allowExt := rowBoolInt(r, "allow_external_channels")
		deletedAt := rowNullTimestampStrict(r, report, "pa_bots:"+id, "deleted_at")
		createdAt := rowTimestampStrict(r, "", report, "pa_bots:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "pa_bots:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_bots (
				id, name, agent_id, session_id, look_json, instructions,
				paused, allow_external_channels, deleted_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, name, agentID, sessID, lookJSON, instructions,
			paused, allowExt, deletedAt, createdAt, updatedAt)
		if err != nil {
			return err
		}
		knownBots[id] = true
		inserted := false
		if n, _ := res.RowsAffected(); n > 0 {
			report.Counts.Bots++
			inserted = true
		}
		bots = append(bots, importedBotInfo{id: id, name: name, inserted: inserted})
		expectedIMMemberID := sql.NullString{String: "bot_" + id, Valid: true}
		expected.expectRowInsert("pa_bots", []string{
			"id", "name", "agent_id", "session_id", "look_json", "instructions",
			"paused", "allow_external_channels", "im_member_id", "deleted_at", "created_at", "updated_at",
		}, "id = ?", []any{id}, inserted,
			id, name, agentID, sessID, lookJSON, instructions,
			paused, allowExt, expectedIMMemberID, deletedAt, createdAt, updatedAt)
		// P0-07 & R14-06: Preserve bot model_id, effort, workspace_id, home_workspace_id, review_schedule_id, current_job_id, scanned_turn!
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_bot", id, map[string]any{
			"model_id":           rowString(r, "model_id"),
			"effort":             rowString(r, "effort"),
			"workspace_id":       rowString(r, "workspace_id"),
			"task_id":            rowString(r, "task_id"),
			"home_workspace_id":  rowString(r, "home_workspace_id"),
			"review_schedule_id": rowString(r, "review_schedule_id"),
			"current_job_id":     rowString(r, "current_job_id"),
			"scanned_turn":       rowInt(r, 0, "scanned_turn"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("pa_bots")
		return nil
	})
	return bots, err
}

func importPAJobs(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownBots, knownJobs map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("pa_jobs") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM pa_jobs`, func(r map[string]any) error {
		expected.recordSource("pa_jobs")
		id := rowString(r, "id")
		botID := rowString(r, "bot_id")
		if id == "" || !knownBots[botID] {
			return fmt.Errorf("%w: pa_jobs row %q references missing bot_id %q", ErrInvalidLegacyData, id, botID)
		}
		status := rowString(r, "status")
		if status == "" {
			status = "open"
		}
		title := rowString(r, "title")
		goal := rowString(r, "goal")
		outcome := rowNullString(r, "outcome")
		summary := rowNullString(r, "summary")
		planUpdatedAt := rowNullTimestampStrict(r, report, "pa_jobs:"+id, "plan_updated_at")
		finishedAt := rowNullTimestampStrict(r, report, "pa_jobs:"+id, "finished_at")
		createdAt := rowTimestampStrict(r, "", report, "pa_jobs:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "pa_jobs:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_jobs (id, bot_id, title, goal, status, outcome, summary, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, botID, title, goal, status, outcome, summary, createdAt, updatedAt)
		if err != nil {
			return err
		}
		knownJobs[id] = true
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotJobs++
		}
		expected.expectRowInsert("pa_jobs", []string{
			"id", "bot_id", "title", "goal", "status", "outcome", "summary", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, botID, title, goal, status, outcome, summary, createdAt, updatedAt)
		// P0-07 & R2-13 & R14-06 & R18-06: Preserve job plan_json, started_by, trigger_ref, finished_at, session_id!
		if err := validateOptionalStrictJSONColumns(r, "pa_jobs:"+id, "plan_json"); err != nil {
			return err
		}
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_job", id, map[string]any{
			"plan_json":       rowString(r, "plan_json"),
			"plan_updated_at": planUpdatedAt.String,
			"started_by":      rowString(r, "started_by"),
			"trigger_ref":     rowString(r, "trigger_ref"),
			"finished_at":     finishedAt.String,
			"session_id":      rowString(r, "session_id"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("pa_jobs")
		return nil
	})
}

func importPAAssignments(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownBots, knownJobs, knownSessions, prunedSessions map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("pa_assignments") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM pa_assignments`, func(r map[string]any) error {
		expected.recordSource("pa_assignments")
		id := rowString(r, "id")
		botID := rowString(r, "bot_id")
		sessID := rowString(r, "session_id")
		if id == "" || !knownBots[botID] {
			return fmt.Errorf("%w: pa_assignments row %q references missing bot/session (%q, %q)", ErrInvalidLegacyData, id, botID, sessID)
		}
		if prunedSessions[sessID] {
			report.Pruned.BotAssignments++
			expected.recordAccounted("pa_assignments")
			return nil
		}
		if !knownSessions[sessID] {
			return fmt.Errorf("%w: pa_assignments row %q references missing bot/session (%q, %q)", ErrInvalidLegacyData, id, botID, sessID)
		}
		var jobID sql.NullString
		if jid := rowString(r, "job_id"); jid != "" && knownJobs[jid] {
			jobID = sql.NullString{String: jid, Valid: true}
		}
		status := rowString(r, "status")
		if status == "" {
			status = "completed"
		}
		title := rowString(r, "title")
		spec := rowString(r, "spec", "reason")
		createdAt := rowTimestampStrict(r, "", report, "pa_assignments:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "pa_assignments:"+id, "updated_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_assignments (
				id, bot_id, job_id, session_id, title, spec, status, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, botID, jobID, sessID, title, spec, status, createdAt, updatedAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotAssignments++
		}
		expected.expectRowInsert("pa_assignments", []string{
			"id", "bot_id", "job_id", "session_id", "title", "spec", "status", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, botID, jobID, sessID, title, spec, status, createdAt, updatedAt)
		// P0-07 & R14-06 & R18-06: Preserve assignment delivery_id, agent_id, model_id, effort, step_index, baseline_json!
		if err := validateOptionalStrictJSONColumns(r, "pa_assignments:"+id, "baseline_json"); err != nil {
			return err
		}
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_assignment", id, map[string]any{
			"delivery_id":   rowString(r, "delivery_id"),
			"agent_id":      rowString(r, "agent_id"),
			"model_id":      rowString(r, "model_id"),
			"effort":        rowString(r, "effort"),
			"step_index":    rowInt(r, 0, "step_index"),
			"baseline_json": rowString(r, "baseline_json"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("pa_assignments")
		return nil
	})
}

func importPAAsks(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	knownBots, knownJobs, knownSessions map[string]bool,
	interIDMap map[string]string,
	expected *reconcileExpectations,
	report *ImportReport,
) error {
	if !legacy.hasTable("pa_asks") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM pa_asks`, func(r map[string]any) error {
		expected.recordSource("pa_asks")
		id := rowString(r, "id")
		botID := rowString(r, "bot_id")
		if id == "" || !knownBots[botID] {
			return fmt.Errorf("%w: pa_asks row %q references missing bot_id %q", ErrInvalidLegacyData, id, botID)
		}
		var jobID, sessID sql.NullString
		if jid := rowString(r, "job_id"); jid != "" && knownJobs[jid] {
			jobID = sql.NullString{String: jid, Valid: true}
		}
		rawSess := rowString(r, "session_id")
		if rawSess != "" && knownSessions[rawSess] {
			sessID = sql.NullString{String: rawSess, Valid: true}
		}
		// Remap interaction_id to session-scoped injective composite ID when applicable (P0-04, R14-05).
		interID := rowNullString(r, "interaction_id")
		if interID.Valid && rawSess != "" {
			if mapped, ok := interIDMap[encodeCompositeKey(rawSess, interID.String)]; ok {
				interID = sql.NullString{String: mapped, Valid: true}
			}
		}
		status := rowString(r, "status")
		if status == "" {
			status = "pending"
		}
		question := rowString(r, "question")
		if err := validateOptionalStrictJSONColumns(r, "pa_asks:"+id, "options_json", "options"); err != nil {
			return err
		}
		optionsJSON := rowNullString(r, "options_json", "options")
		answer := rowNullString(r, "answer")
		createdAt := rowTimestampStrict(r, "", report, "pa_asks:"+id, "created_at")
		answeredAt := rowNullTimestampStrict(r, report, "pa_asks:"+id, "answered_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_asks (
				id, bot_id, job_id, session_id, interaction_id, question, options_json,
				status, answer, created_at, answered_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, botID, jobID, sessID, interID, question, optionsJSON, status, answer, createdAt, answeredAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotAsks++
		}
		expected.expectRowInsert("pa_asks", []string{
			"id", "bot_id", "job_id", "session_id", "interaction_id", "question", "options_json",
			"status", "answer", "created_at", "answered_at",
		}, "id = ?", []any{id}, n > 0,
			id, botID, jobID, sessID, interID, question, optionsJSON, status, answer, createdAt, answeredAt)
		// P0-07 & R14-06: Preserve ask_key losslessly!
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_ask", id, map[string]any{
			"ask_key": rowString(r, "ask_key"),
		}); err != nil {
			return err
		}
		expected.recordAccounted("pa_asks")
		return nil
	})
}

func importPAEvents(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownBots, knownJobs map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("pa_events") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM pa_events`+legacy.creationOrder("pa_events"), func(r map[string]any) error {
		expected.recordSource("pa_events")
		id := rowString(r, "id")
		botID := rowString(r, "bot_id")
		if id == "" || !knownBots[botID] {
			return fmt.Errorf("%w: pa_events row %q references missing bot_id %q", ErrInvalidLegacyData, id, botID)
		}
		var jobID sql.NullString
		if jid := rowString(r, "job_id"); jid != "" && knownJobs[jid] {
			jobID = sql.NullString{String: jid, Valid: true}
		}
		// P0-07 & R2-13 & R15-07 & R16-05: Preserve event delivery state, event_key, wake, error, attempts, validated seen_at!
		payloadObj, pErr := decodeOptionalStrictJSONObject(r, "pa_events:"+id+".payload", "payload_json", "payload")
		if pErr != nil {
			return pErr
		}
		deliveryMeta := map[string]any{}
		for _, col := range []string{"source", "event_key", "state", "delivery_id", "error", "attempt_key"} {
			if s := rowString(r, col); s != "" {
				deliveryMeta[col] = s
			}
		}
		if seenAt := rowNullTimestampStrict(r, report, "pa_events:"+id, "seen_at"); seenAt.Valid {
			deliveryMeta["seen_at"] = seenAt.String
		}
		if v := rowNullInt(r, "wake"); v.Valid {
			deliveryMeta["wake"] = v.Int64 != 0
		}
		if v := rowNullInt(r, "attempts"); v.Valid {
			deliveryMeta["attempts"] = v.Int64
		}
		if len(deliveryMeta) > 0 {
			payloadObj["_legacy_delivery"] = deliveryMeta
		}
		encodedPayload, _ := json.Marshal(payloadObj)
		turnSource := rowString(r, "turn_source", "source")
		if turnSource == "" {
			turnSource = "dm"
		}
		kind := rowString(r, "kind")
		createdAt := rowTimestampStrict(r, "", report, "pa_events:"+id, "created_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_events (id, bot_id, job_id, kind, turn_source, payload_json, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`, id, botID, jobID, kind, turnSource, string(encodedPayload), createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotEvents++
		}
		expected.expectRowInsert("pa_events", []string{
			"id", "bot_id", "job_id", "kind", "turn_source", "payload_json", "created_at",
		}, "id = ?", []any{id}, n > 0,
			id, botID, jobID, kind, turnSource, string(encodedPayload), createdAt)
		expected.recordAccounted("pa_events")
		return nil
	})
}

func importPAConnectors(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownBots map[string]bool, expected *reconcileExpectations, report *ImportReport) ([]managedConnectorRef, error) {
	if !legacy.hasTable("pa_connectors") {
		return nil, nil
	}
	var managed []managedConnectorRef
	err := legacy.streamRows(ctx, `SELECT * FROM pa_connectors`, func(r map[string]any) error {
		expected.recordSource("pa_connectors")
		id := rowString(r, "id")
		botID := rowString(r, "bot_id")
		tokenHash := rowString(r, "token_hash")
		if id == "" || !knownBots[botID] || tokenHash == "" {
			return fmt.Errorf("%w: pa_connectors row %q has empty id/token_hash or missing bot_id %q", ErrInvalidLegacyData, id, botID)
		}
		if err := validateSafeSinglePathSegment("connector_id", id); err != nil {
			return err
		}
		rawCredVer := rowString(r, "credential_version")
		if rawCredVer != "" {
			if err := validateConnectorCredentialVersion(rawCredVer); err != nil {
				return err
			}
		}
		credVer := rawCredVer
		if credVer == "" {
			credVer = "legacy-" + id
		}
		name := rowString(r, "name")
		desc := rowString(r, "description")
		wake := rowBoolInt(r, "wake")
		revokedAt := rowNullTimestampStrict(r, report, "pa_connectors:"+id, "revoked_at")
		lastEventAt := rowNullTimestampStrict(r, report, "pa_connectors:"+id, "last_event_at")
		createdAt := rowTimestampStrict(r, "", report, "pa_connectors:"+id, "created_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_connectors (
				id, bot_id, name, description, wake, token_hash, credential_version,
				revoked_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, botID, name, desc, wake, tokenHash, credVer, revokedAt, createdAt, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotConnectors++
		}
		expected.expectRowInsert("pa_connectors", []string{
			"id", "bot_id", "name", "description", "wake", "token_hash", "credential_version",
			"revoked_at", "created_at", "updated_at",
		}, "id = ?", []any{id}, n > 0,
			id, botID, name, desc, wake, tokenHash, credVer, revokedAt, createdAt, createdAt)
		if rawCredVer != "" && !revokedAt.Valid {
			managed = append(managed, managedConnectorRef{
				BotID:             botID,
				ConnectorID:       id,
				CredentialVersion: rawCredVer,
			})
		}
		// P0-07 & R2-13 & R14-06: Preserve connector provenance losslessly with exact reconciliation!
		if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_connector", id, map[string]any{
			"origin_job_id":  rowString(r, "origin_job_id"),
			"creator_bot_id": rowString(r, "creator_bot_id"),
			"last_event_at":  lastEventAt.String,
			"managed":        rawCredVer != "",
		}); err != nil {
			return err
		}
		expected.recordAccounted("pa_connectors")
		return nil
	})
	return managed, err
}

func importPAConnectorAudits(ctx context.Context, legacy *legacyReader, tx *sql.Tx, knownBots map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("pa_connector_audit") {
		return nil
	}
	knownConns, err := loadExistingIDs(ctx, tx, "pa_connectors")
	if err != nil {
		return err
	}
	idx := 0
	return legacy.streamRows(ctx, `SELECT * FROM pa_connector_audit ORDER BY rowid ASC`, func(r map[string]any) error {
		expected.recordSource("pa_connector_audit")
		connID := rowString(r, "binding_id", "connector_id")
		botID := rowString(r, "bot_id")
		if connID == "" || !knownConns[connID] || !knownBots[botID] {
			return fmt.Errorf("%w: pa_connector_audit references missing connector/bot (%q, %q)", ErrInvalidLegacyData, connID, botID)
		}
		idx++
		op := rowString(r, "operation", "status")
		if op == "" {
			op = "audit"
		}
		reqID := rowString(r, "request_id", "event_id")
		if reqID == "" {
			reqID = fmt.Sprintf("audit-%d", idx)
		}
		auditID := "legacy-audit:" + encodeCompositeKey(connID, reqID, strconv.Itoa(idx))
		evID := encodeCompositeKey(reqID, strconv.Itoa(idx))
		actor := rowString(r, "actor")
		createdAt := rowTimestampStrict(r, "", report, "pa_connector_audit:"+auditID, "at", "created_at")

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.pa_connector_audit (
				id, connector_id, bot_id, event_id, payload_hash, status, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`, auditID, connID, botID, evID, actor, op, createdAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.BotConnectorAudits++
		}
		expected.expectRowInsert("pa_connector_audit", []string{
			"id", "connector_id", "bot_id", "event_id", "payload_hash", "status", "created_at",
		}, "id = ?", []any{auditID}, n > 0,
			auditID, connID, botID, evID, actor, op, createdAt)
		expected.recordAccounted("pa_connector_audit")
		return nil
	})
}

// importPAIntoUnifiedIM migrates legacy PA group rooms, group messages, group attachments (rebased to
// targetDataDir), conversation membership generations, bot DM epochs (joined with pa_dm_lifetimes!),
// reactions, and scope-accurate read cursors (pa_channel_reads) into M1's unified local-first
// IM tables with verbatim IDs, injective composite keys, and full reconciliation (P0-05, R2-05, R14-01..R14-06).
func importPAIntoUnifiedIM(
	ctx context.Context,
	legacy *legacyReader,
	tx *sql.Tx,
	importedBots []importedBotInfo,
	knownBots map[string]bool,
	legacyDataDir, targetDataDir string,
	expected *reconcileExpectations,
	report *ImportReport,
) ([]pendingAttachmentRef, error) {
	hasAnyIM := legacy.hasTable("pa_group_rooms") ||
		legacy.hasTable("pa_group_messages") ||
		legacy.hasTable("pa_group_attachments") ||
		legacy.hasTable("pa_conversations") ||
		legacy.hasTable("pa_channel_entries") ||
		legacy.hasTable("pa_channel_epochs") ||
		len(importedBots) > 0
	if !hasAnyIM {
		return nil, nil
	}

	absLegacyDir := ""
	if strings.TrimSpace(legacyDataDir) != "" {
		var err error
		absLegacyDir, err = canonicalizeMaybeNonExistentPath(legacyDataDir)
		if err != nil {
			return nil, err
		}
	}
	absTargetDir := ""
	if strings.TrimSpace(targetDataDir) != "" {
		var err error
		absTargetDir, err = canonicalizeMaybeNonExistentPath(targetDataDir)
		if err != nil {
			return nil, err
		}
	}

	knownMembers := map[string]bool{}
	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO main.im_members (id, locality, remote_id, kind, status, handle, display_name, host_label, is_local, local_bot_id, sync_state, created_at, updated_at)
		VALUES (?, 'local', NULL, 'human', 'active', 'owner', 'Owner', NULL, 1, NULL, 'local_only', ?, ?)
	`, localOwnerMemberID, deterministicEpochFallback, deterministicEpochFallback)
	if err != nil {
		return nil, err
	}
	knownMembers[localOwnerMemberID] = true
	ownerN, _ := res.RowsAffected()
	if ownerN > 0 {
		report.Counts.IMMembers++
	}
	expected.expectRowInsert("im_members", []string{
		"id", "locality", "remote_id", "kind", "status", "handle", "display_name", "host_label", "is_local", "local_bot_id", "sync_state", "created_at", "updated_at",
	}, "id = ?", []any{localOwnerMemberID}, ownerN > 0,
		localOwnerMemberID, "local", sql.NullString{}, "human", "active", "owner", "Owner", sql.NullString{}, 1, sql.NullString{}, "local_only", deterministicEpochFallback, deterministicEpochFallback)

	botMemberByBotID := map[string]string{}
	for _, b := range importedBots {
		memID := "bot_" + b.id
		handle := sanitizeHandle(b.name)
		if handle == "" {
			handle = "bot-" + b.id
		}
		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.im_members (
				id, locality, remote_id, kind, status, handle, display_name, host_label, is_local, local_bot_id, sync_state, created_at, updated_at
			) VALUES (?, 'local', NULL, 'bot', 'active', ?, ?, NULL, 1, ?, 'local_only', ?, ?)
		`, memID, handle, b.name, b.id, deterministicEpochFallback, deterministicEpochFallback)
		if err != nil {
			return nil, err
		}
		botMemN, _ := res.RowsAffected()
		if botMemN > 0 {
			report.Counts.IMMembers++
		}
		expected.expectRowInsert("im_members", []string{
			"id", "locality", "remote_id", "kind", "status", "handle", "display_name", "host_label", "is_local", "local_bot_id", "sync_state", "created_at", "updated_at",
		}, "id = ?", []any{memID}, botMemN > 0,
			memID, "local", sql.NullString{}, "bot", "active", handle, b.name, sql.NullString{}, 1, sql.NullString{String: b.id, Valid: true}, "local_only", deterministicEpochFallback, deterministicEpochFallback)
		// R15-04: Only link im_member_id for bots newly inserted in this transaction so cleared or
		// mutated im_member_id values on pre-existing target rows are NEVER silently repaired!
		if b.inserted {
			if _, err := tx.ExecContext(ctx, `UPDATE main.pa_bots SET im_member_id = ? WHERE id = ? AND im_member_id IS NULL`, memID, b.id); err != nil {
				return nil, err
			}
		}
		knownMembers[memID] = true
		botMemberByBotID[b.id] = memID
	}

	// R15-01: Load ALL pre-existing target conversations AND their kind so NO imported or
	// synthesized DM/group conversation can EVER collide with a conversation of the opposite kind!
	knownConvs := map[string]bool{}
	convKindByID := map[string]string{}
	{
		rows, err := tx.QueryContext(ctx, `SELECT id, kind FROM main.im_conversations`)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var cid, ckind string
			if err := rows.Scan(&cid, &ckind); err != nil {
				_ = rows.Close()
				return nil, err
			}
			knownConvs[cid] = true
			convKindByID[cid] = ckind
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	// ensuredConvs tracks conversations processed in THIS import pass so forced reimports
	// deterministically verify fallback conversations, memberships, and read cursors too (R2-04).
	ensuredConvs := map[string]bool{}
	convCreatedAtByID := map[string]string{}

	// 1 & 2. R2-04 & R14-01 & R15-01: Merge pa_group_rooms and pa_conversations FIRST using EXACT
	// VERBATIM channel/conversation IDs BEFORE reading DM lifetimes/epochs so every explicit group
	// conversation kind is registered in convKindByID and NO DM lifetime or synthesized "pa-epoch:<ep>"
	// can ever merge into a group channel (or vice versa)!
	type mergedIMConv struct {
		id            string
		hasRoom       bool
		roomTitle     string
		roomTopic     string
		roomCreatedAt sql.NullString
		roomUpdatedAt sql.NullString
		hasConv       bool
		convKind      string
		convName      string
		convTopic     string
		convCreatedAt sql.NullString
		convUpdatedAt sql.NullString
	}
	mergedConvs := map[string]*mergedIMConv{}
	var mergedOrder []string
	ensureMergedConv := func(id string) *mergedIMConv {
		if m, ok := mergedConvs[id]; ok {
			return m
		}
		m := &mergedIMConv{id: id}
		mergedConvs[id] = m
		mergedOrder = append(mergedOrder, id)
		return m
	}

	if legacy.hasTable("pa_group_rooms") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_group_rooms`, func(r map[string]any) error {
			expected.recordSource("pa_group_rooms")
			chID := rowString(r, "channel_id", "id")
			if chID == "" {
				return fmt.Errorf("%w: pa_group_rooms row has empty channel_id", ErrInvalidLegacyData)
			}
			m := ensureMergedConv(chID)
			title := rowString(r, "title", "name")
			topic := rowString(r, "topic")
			createdAt := rowNullTimestampStrict(r, report, "pa_group_rooms:"+chID, "created_at")
			updatedAt := rowNullTimestampStrict(r, report, "pa_group_rooms:"+chID, "updated_at")
			if m.hasRoom {
				if (m.roomTitle != "" && title != "" && m.roomTitle != title) ||
					(m.roomTopic != "" && topic != "" && m.roomTopic != topic) ||
					(m.roomCreatedAt.Valid && createdAt.Valid && !timestampInstantsEqual(m.roomCreatedAt.String, createdAt.String)) ||
					(m.roomUpdatedAt.Valid && updatedAt.Valid && !timestampInstantsEqual(m.roomUpdatedAt.String, updatedAt.String)) {
					return fmt.Errorf("%w: conflicting duplicate pa_group_rooms rows for %q", ErrReconciliationFailed, chID)
				}
			}
			m.hasRoom = true
			if title != "" {
				m.roomTitle = title
			}
			if topic != "" {
				m.roomTopic = topic
			}
			if createdAt.Valid {
				m.roomCreatedAt = createdAt
			}
			if updatedAt.Valid {
				m.roomUpdatedAt = updatedAt
			}
			expected.recordAccounted("pa_group_rooms")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_group_rooms: %w", err)
		}
	}

	if legacy.hasTable("pa_conversations") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_conversations`, func(r map[string]any) error {
			expected.recordSource("pa_conversations")
			cid := rowString(r, "id")
			if cid == "" {
				return fmt.Errorf("%w: pa_conversations row has empty id", ErrInvalidLegacyData)
			}
			m := ensureMergedConv(cid)
			kind := rowString(r, "kind")
			if kind != "dm" {
				kind = "channel"
			}
			name := rowString(r, "title", "name")
			topic := rowString(r, "topic")
			createdAt := rowNullTimestampStrict(r, report, "pa_conversations:"+cid, "created_at")
			updatedAt := rowNullTimestampStrict(r, report, "pa_conversations:"+cid, "updated_at")
			if m.hasConv {
				if (m.convKind != "" && m.convKind != kind) ||
					(m.convName != "" && name != "" && m.convName != name) ||
					(m.convTopic != "" && topic != "" && m.convTopic != topic) ||
					(m.convCreatedAt.Valid && createdAt.Valid && !timestampInstantsEqual(m.convCreatedAt.String, createdAt.String)) ||
					(m.convUpdatedAt.Valid && updatedAt.Valid && !timestampInstantsEqual(m.convUpdatedAt.String, updatedAt.String)) {
					return fmt.Errorf("%w: conflicting duplicate pa_conversations rows for %q", ErrReconciliationFailed, cid)
				}
			}
			m.hasConv = true
			m.convKind = kind
			if name != "" {
				m.convName = name
			}
			if topic != "" {
				m.convTopic = topic
			}
			if createdAt.Valid {
				m.convCreatedAt = createdAt
			}
			if updatedAt.Valid {
				m.convUpdatedAt = updatedAt
			}
			expected.recordAccounted("pa_conversations")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_conversations: %w", err)
		}
	}

	for _, cid := range mergedOrder {
		m := mergedConvs[cid]
		kind := "channel"
		if m.hasConv && m.hasRoom {
			if m.convKind == "dm" {
				return nil, fmt.Errorf("%w: conversation %q has conflicting kind (dm in pa_conversations vs group room in pa_group_rooms)", ErrReconciliationFailed, cid)
			}
			kind = "channel"
		} else if m.hasConv {
			kind = m.convKind
		}
		if existingKind, exists := convKindByID[cid]; exists && existingKind != kind {
			return nil, fmt.Errorf("%w: conversation %q kind %q collides with existing %q conversation", ErrReconciliationFailed, cid, kind, existingKind)
		}

		if m.roomTitle != "" && m.convName != "" && m.roomTitle != m.convName {
			return nil, fmt.Errorf("%w: conversation %q has conflicting titles (%q vs %q)", ErrReconciliationFailed, cid, m.roomTitle, m.convName)
		}
		name := m.roomTitle
		if name == "" {
			name = m.convName
		}
		if name == "" {
			name = cid
		}

		if m.roomTopic != "" && m.convTopic != "" && m.roomTopic != m.convTopic {
			return nil, fmt.Errorf("%w: conversation %q has conflicting topics (%q vs %q)", ErrReconciliationFailed, cid, m.roomTopic, m.convTopic)
		}
		topic := m.roomTopic
		if topic == "" {
			topic = m.convTopic
		}

		// R6-03: Compare normalized timestamp instants rather than raw strings so equivalent
		// instants (e.g. 2026-10-01T00:00:00Z vs 2026-10-01T08:00:00+08:00) do not falsely
		// conflict while retaining the authoritative pa_conversations timestamp.
		if m.roomCreatedAt.Valid && m.convCreatedAt.Valid && !timestampInstantsEqual(m.roomCreatedAt.String, m.convCreatedAt.String) {
			return nil, fmt.Errorf("%w: conversation %q has conflicting created_at (%q vs %q)", ErrReconciliationFailed, cid, m.roomCreatedAt.String, m.convCreatedAt.String)
		}
		createdAt := deterministicEpochFallback
		if m.convCreatedAt.Valid {
			createdAt = m.convCreatedAt.String
		} else if m.roomCreatedAt.Valid {
			createdAt = m.roomCreatedAt.String
		}

		if m.roomUpdatedAt.Valid && m.convUpdatedAt.Valid && !timestampInstantsEqual(m.roomUpdatedAt.String, m.convUpdatedAt.String) {
			return nil, fmt.Errorf("%w: conversation %q has conflicting updated_at (%q vs %q)", ErrReconciliationFailed, cid, m.roomUpdatedAt.String, m.convUpdatedAt.String)
		}
		updatedAt := createdAt
		if m.convUpdatedAt.Valid {
			updatedAt = m.convUpdatedAt.String
		} else if m.roomUpdatedAt.Valid {
			updatedAt = m.roomUpdatedAt.String
		}

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
			VALUES (?, NULL, ?, ?, ?, NULL, 'local_only', ?, ?)
		`, cid, kind, name, topic, createdAt, updatedAt)
		if err != nil {
			return nil, err
		}
		knownConvs[cid] = true
		convKindByID[cid] = kind
		ensuredConvs[cid] = true
		convCreatedAtByID[cid] = createdAt
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.IMConversations++
		}
		expected.expectRowInsert("im_conversations", []string{
			"id", "remote_id", "kind", "name", "topic", "dm_key", "sync_state", "created_at", "updated_at",
		}, "id = ?", []any{cid}, n > 0,
			cid, sql.NullString{}, kind, name, topic, sql.NullString{}, "local_only", createdAt, updatedAt)
	}

	// Build exact verbatim epoch -> (botID, sessionID, channelID) mapping by joining pa_channel_epochs
	// with pa_dm_lifetimes, validating global conversation kind ownership against convKindByID (P0-05, R2-05, R14-02, R15-01)!
	type epochInfo struct {
		botID     string
		sessionID string
		channelID string
	}
	epochs := map[string]epochInfo{}
	dmLifetimeByBotSess := map[string]string{}
	dmLifetimeByEpoch := map[string]string{}
	channelBotOwner := map[string]string{}
	if legacy.hasTable("pa_dm_lifetimes") {
		if err := legacy.streamRows(ctx, `SELECT * FROM pa_dm_lifetimes`, func(r map[string]any) error {
			expected.recordSource("pa_dm_lifetimes")
			bID := rowString(r, "bot_id")
			sID := rowString(r, "session_id")
			ep := rowString(r, "epoch")
			cID := rowString(r, "channel_id")
			if cID == "" {
				return fmt.Errorf("%w: pa_dm_lifetimes row has empty channel_id", ErrInvalidLegacyData)
			}
			// R15-01: A DM lifetime MUST NEVER reference a non-DM (e.g. group channel) conversation!
			if existingKind, exists := convKindByID[cID]; exists && existingKind != "dm" {
				return fmt.Errorf("%w: DM lifetime channel %q collides with existing %q conversation", ErrReconciliationFailed, cID, existingKind)
			}
			convKindByID[cID] = "dm"
			if bID != "" && sID != "" {
				bsKey := encodeCompositeKey(bID, sID)
				if prev, ok := dmLifetimeByBotSess[bsKey]; ok && prev != cID {
					return fmt.Errorf("%w: conflicting pa_dm_lifetimes channel_id for (%q, %q): %q vs %q", ErrReconciliationFailed, bID, sID, prev, cID)
				}
				dmLifetimeByBotSess[bsKey] = cID
			}
			if ep != "" {
				if prev, ok := dmLifetimeByEpoch[ep]; ok && prev != cID {
					return fmt.Errorf("%w: conflicting pa_dm_lifetimes channel_id for epoch %q: %q vs %q", ErrReconciliationFailed, ep, prev, cID)
				}
				dmLifetimeByEpoch[ep] = cID
			}
			if bID != "" {
				if prevBot, ok := channelBotOwner[cID]; ok && prevBot != bID {
					return fmt.Errorf("%w: conflicting bot ownership for DM channel %q: %q vs %q", ErrReconciliationFailed, cID, prevBot, bID)
				}
				channelBotOwner[cID] = bID
			}
			expected.recordAccounted("pa_dm_lifetimes")
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: read pa_dm_lifetimes: %w", err)
		}
	}
	if legacy.hasTable("pa_channel_epochs") {
		if err := legacy.streamRows(ctx, `SELECT * FROM pa_channel_epochs`, func(r map[string]any) error {
			expected.recordSource("pa_channel_epochs")
			ep := rowString(r, "epoch")
			bID := rowString(r, "bot_id")
			sID := rowString(r, "session_id")
			if ep == "" {
				return fmt.Errorf("%w: pa_channel_epochs row has empty epoch", ErrInvalidLegacyData)
			}
			chID := ""
			if bID != "" && sID != "" {
				chID = dmLifetimeByBotSess[encodeCompositeKey(bID, sID)]
			}
			if chID == "" {
				chID = dmLifetimeByEpoch[ep]
			}
			if chID == "" {
				chID = "pa-epoch:" + ep
			}
			// R15-01: Reject any DM epoch (including synthesized "pa-epoch:<ep>") colliding with a group channel!
			if existingKind, exists := convKindByID[chID]; exists && existingKind != "dm" {
				return fmt.Errorf("%w: DM epoch %q channel %q collides with existing %q conversation", ErrReconciliationFailed, ep, chID, existingKind)
			}
			convKindByID[chID] = "dm"
			info := epochInfo{botID: bID, sessionID: sID, channelID: chID}
			if prev, exists := epochs[ep]; exists && prev != info {
				return fmt.Errorf("%w: conflicting pa_channel_epochs mapping for epoch %q: %+v vs %+v", ErrReconciliationFailed, ep, prev, info)
			}
			if bID != "" {
				if prevBot, ok := channelBotOwner[chID]; ok && prevBot != bID {
					return fmt.Errorf("%w: conflicting bot ownership for epoch channel %q: %q vs %q", ErrReconciliationFailed, chID, prevBot, bID)
				}
				channelBotOwner[chID] = bID
			}
			epochs[ep] = info
			expected.recordAccounted("pa_channel_epochs")
			return nil
		}); err != nil {
			return nil, fmt.Errorf("importer: read pa_channel_epochs: %w", err)
		}
	}

	// 3. PA Conversation Members -> im_conversation_members (verbatim channel_id + injective composite meta key, P0-05, R14-01, R14-05, R14-06)
	if legacy.hasTable("pa_conversation_members") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_conversation_members`, func(r map[string]any) error {
			expected.recordSource("pa_conversation_members")
			chID := rowString(r, "channel_id")
			if chID == "" || !knownConvs[chID] {
				return fmt.Errorf("%w: pa_conversation_members references missing channel_id %q", ErrInvalidLegacyData, chID)
			}
			actorKind := rowString(r, "actor_kind")
			actorID := rowString(r, "actor_id")
			memberID, err := resolveOrCreateIMMember(ctx, tx, actorKind, actorID, "", botMemberByBotID, knownMembers, expected, report)
			if err != nil {
				return err
			}
			active := 1
			if _, ok := r["active"]; ok {
				active = rowBoolInt(r, "active")
			}
			gen := rowInt(r, 1, "generation")
			role := "member"
			if active == 0 {
				role = fmt.Sprintf("inactive:gen=%d", gen)
			} else if gen > 1 {
				role = fmt.Sprintf("member:gen=%d", gen)
			}
			joinedAt := convCreatedAtByID[chID]
			if joinedAt == "" {
				joinedAt = deterministicEpochFallback
			}
			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.im_conversation_members (conversation_id, member_id, role, joined_at)
				VALUES (?, ?, ?, ?)
			`, chID, memberID, role, joinedAt)
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.IMConversationMembers++
			}
			expected.expectRowInsert("im_conversation_members", []string{"conversation_id", "member_id", "role", "joined_at"},
				"conversation_id = ? AND member_id = ?", []any{chID, memberID}, n > 0,
				chID, memberID, role, joinedAt)
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "im_member_gen", encodeCompositeKey(chID, memberID), map[string]any{
				"conversation_id": chID,
				"member_id":       memberID,
				"active":          active != 0,
				"generation":      gen,
			}); err != nil {
				return err
			}
			expected.recordAccounted("pa_conversation_members")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_conversation_members: %w", err)
		}
	}

	seenIMMessageIDs := map[string]bool{}
	type groupMsgScope struct {
		channelID      string
		epoch          string
		hasAttachments bool
		attachmentsRaw string
	}
	groupMsgByID := map[string]groupMsgScope{}
	var groupMsgOrder []string

	// 4. PA Group Messages -> im_messages (verbatim IDs + exact reconciled metadata, P0-05, R2-05, R14-01, R14-06, R16-01, R17-02)
	if legacy.hasTable("pa_group_messages") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_group_messages ORDER BY channel_id ASC, seq ASC, rowid ASC`, func(r map[string]any) error {
			expected.recordSource("pa_group_messages")
			msgID := rowString(r, "id")
			chID := rowString(r, "channel_id")
			if msgID == "" || chID == "" {
				return fmt.Errorf("%w: pa_group_messages row has empty id or channel_id", ErrInvalidLegacyData)
			}
			if seenIMMessageIDs[msgID] {
				return fmt.Errorf("%w: duplicate IM message id %q", ErrReconciliationFailed, msgID)
			}
			seenIMMessageIDs[msgID] = true
			attRaw, hasAtt := rowHasPresentValue(r, "attachments")
			groupMsgByID[msgID] = groupMsgScope{
				channelID:      chID,
				epoch:          rowString(r, "epoch"),
				hasAttachments: hasAtt,
				attachmentsRaw: attRaw,
			}
			groupMsgOrder = append(groupMsgOrder, msgID)
			if existingKind, exists := convKindByID[chID]; exists && existingKind != "channel" {
				return fmt.Errorf("%w: group message %q references non-channel conversation %q (kind=%q)", ErrReconciliationFailed, msgID, chID, existingKind)
			}
			createdAt := rowTimestampStrict(r, "", report, "pa_group_messages:"+msgID, "created_at")
			if !ensuredConvs[chID] {
				res, err := tx.ExecContext(ctx, `
					INSERT OR IGNORE INTO main.im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
					VALUES (?, NULL, 'channel', ?, '', NULL, 'local_only', ?, ?)
				`, chID, chID, createdAt, createdAt)
				if err != nil {
					return err
				}
				knownConvs[chID] = true
				convKindByID[chID] = "channel"
				ensuredConvs[chID] = true
				convCreatedAtByID[chID] = createdAt
				n, _ := res.RowsAffected()
				if n > 0 {
					report.Counts.IMConversations++
				}
				expected.expectRowInsert("im_conversations", []string{
					"id", "remote_id", "kind", "name", "topic", "dm_key", "sync_state", "created_at", "updated_at",
				}, "id = ?", []any{chID}, n > 0,
					chID, sql.NullString{}, "channel", chID, "", sql.NullString{}, "local_only", createdAt, createdAt)
			}
			memberID, err := resolveOrCreateIMMember(
				ctx, tx,
				rowString(r, "author_kind"),
				rowString(r, "author_id"),
				rowString(r, "author_name"),
				botMemberByBotID, knownMembers, expected, report,
			)
			if err != nil {
				return err
			}
			if err := validateOptionalStrictJSONColumns(r, "pa_group_messages:"+msgID, "mentioned", "reactions", "context_items", "composer_document"); err != nil {
				return err
			}
			mentions := rowString(r, "mentioned")
			if mentions == "" {
				mentions = "[]"
			}
			reactions := rowString(r, "reactions")
			if reactions == "" {
				reactions = "[]"
			}
			rootID := rowNullString(r, "root_id")
			body := rowString(r, "text")
			clientMsgID := "legacy-pa-group:" + msgID
			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.im_messages (
					id, conversation_id, sender_member_id, root_id, client_msg_id,
					body, mentions_json, reactions_json, sync_state, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local_only', ?)
			`, msgID, chID, memberID, rootID, clientMsgID, body, mentions, reactions, createdAt)
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.IMMessages++
			}
			expected.expectRowInsert("im_messages", []string{
				"id", "remote_id", "conversation_id", "sender_member_id", "root_id", "client_msg_id",
				"body", "mentions_json", "reactions_json", "sync_state", "edited_at", "created_at",
			}, "id = ?", []any{msgID}, n > 0,
				msgID, sql.NullString{}, chID, memberID, rootID, clientMsgID, body, mentions, reactions, "local_only", sql.NullString{}, createdAt)
			// Preserve attachments, also_send, context_items, composer_document losslessly with exact reconciliation (R14-06)!
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "im_message", msgID, map[string]any{
				"attachments":       rowString(r, "attachments"),
				"also_send":         rowBoolInt(r, "also_send"),
				"context_items":     rowString(r, "context_items"),
				"composer_document": rowString(r, "composer_document"),
			}); err != nil {
				return err
			}
			expected.recordAccounted("pa_group_messages")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_group_messages: %w", err)
		}
	}

	// 4b. PA Group Attachments -> lossless attachment records (with REBASED target storage_path!) + exact file copy plan
	// + BIDIRECTIONAL attachment validation across pa_group_attachments <-> pa_group_messages (R2-05, R12-01, R13-01, R16-01, R17-02)
	type importedGroupAttachment struct {
		id        string
		channelID string
		epoch     string
		messageID string
	}
	groupAttByID := map[string]importedGroupAttachment{}
	// R18-01: Single authoritative attachment -> owning message map spanning BOTH explicit
	// pa_group_attachments.message_id bindings AND reverse pa_group_messages.attachments[].ref bindings!
	attOwnerByID := map[string]string{}
	attIDsByMessage := map[string][]string{}
	attSeenForMessage := map[string]map[string]bool{}
	addMessageAttachment := func(msgID, attID string) {
		if attSeenForMessage[msgID] == nil {
			attSeenForMessage[msgID] = map[string]bool{}
		}
		if attSeenForMessage[msgID][attID] {
			return
		}
		attSeenForMessage[msgID][attID] = true
		attIDsByMessage[msgID] = append(attIDsByMessage[msgID], attID)
	}

	var groupAttachments []pendingAttachmentRef
	if legacy.hasTable("pa_group_attachments") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_group_attachments`+legacy.creationOrder("pa_group_attachments"), func(r map[string]any) error {
			expected.recordSource("pa_group_attachments")
			// R13-01: Preserve exact non-empty raw attachment, channel, and message IDs verbatim
			// (never TrimSpace) so distinct IDs like "a", "a ", and " a" never collide!
			attID := rowString(r, "id")
			chID := rowString(r, "channel_id")
			if attID == "" || chID == "" {
				return fmt.Errorf("%w: pa_group_attachments row has empty id or channel_id", ErrInvalidLegacyData)
			}
			if err := validateSafeSinglePathSegment("attachment_id", attID); err != nil {
				return err
			}
			if existingKind, exists := convKindByID[chID]; exists && existingKind != "channel" {
				return fmt.Errorf("%w: group attachment %q references non-channel conversation %q (kind=%q)", ErrReconciliationFailed, attID, chID, existingKind)
			}
			// R12-01: Preserve exact storage_path bytes verbatim and require non-empty storage_path!
			storagePath := rowString(r, "storage_path")
			if storagePath == "" {
				return fmt.Errorf("%w: pa_group_attachments row %q has empty storage_path", ErrInvalidLegacyData, attID)
			}
			relPath, rErr := resolveAttachmentRelativePath(absLegacyDir, storagePath)
			if rErr != nil {
				return rErr
			}
			rebasedStoragePath := relPath
			if absTargetDir != "" {
				rebasedStoragePath = filepath.Join(absTargetDir, relPath)
			}
			groupAttachments = append(groupAttachments, pendingAttachmentRef{
				AttachmentID: attID,
				SourceRel:    relPath,
				DestRel:      relPath,
			})
			attEpoch := rowString(r, "epoch")
			// R17-02: Explicitly distinguish SQL NULL from empty string "" in pa_group_attachments.message_id!
			// SQL NULL is valid (TS uploads with message_id=NULL and links via pa_group_messages.attachments[].ref),
			// whereas an explicitly empty string "" is malformed and MUST fail closed!
			msgID, hasMsgID := rowHasPresentValue(r, "message_id")
			if hasMsgID && msgID == "" {
				return fmt.Errorf("%w: group attachment %q has empty string message_id (must be SQL NULL or valid message ID)", ErrInvalidLegacyData, attID)
			}
			// R16-01: Strictly require every non-NULL message_id on a group attachment to belong
			// to an imported group message in the EXACT SAME legacy group conversation and epoch!
			if hasMsgID && msgID != "" {
				gm, exists := groupMsgByID[msgID]
				if !exists {
					return fmt.Errorf("%w: group attachment %q references unknown or non-group message %q", ErrInvalidLegacyData, attID, msgID)
				}
				if gm.channelID != chID {
					return fmt.Errorf("%w: group attachment %q (channel %q) references message %q belonging to different group %q", ErrInvalidLegacyData, attID, chID, msgID, gm.channelID)
				}
				if gm.epoch != attEpoch {
					return fmt.Errorf("%w: group attachment %q (epoch %q) references message %q belonging to different epoch %q", ErrInvalidLegacyData, attID, attEpoch, msgID, gm.epoch)
				}
			}
			groupAttByID[attID] = importedGroupAttachment{
				id:        attID,
				channelID: chID,
				epoch:     attEpoch,
				messageID: msgID,
			}
			createdAt := rowTimestampStrict(r, "", report, "pa_group_attachments:"+attID, "created_at")
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_group_attachment", attID, map[string]any{
				"id":            attID,
				"channel_id":    chID,
				"epoch":         attEpoch,
				"message_id":    msgID,
				"storage_path":  rebasedStoragePath,
				"relative_path": filepath.ToSlash(relPath),
				"mime":          rowString(r, "mime"),
				"size":          rowInt(r, 0, "size"),
				"name":          rowString(r, "name"),
				"created_at":    createdAt,
			}); err != nil {
				return err
			}
			if hasMsgID && msgID != "" {
				attOwnerByID[attID] = msgID
				addMessageAttachment(msgID, attID)
			}
			report.Counts.IMAttachments++
			expected.recordAccounted("pa_group_attachments")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_group_attachments: %w", err)
		}
	}

	// R17-02: Reverse-validate EVERY pa_group_messages.attachments[].ref reference against groupAttByID
	// (matching packages/host/src/pa/channel-service.ts:648-658: every non-path: ref MUST exist in
	// pa_group_attachments, belong to the EXACT SAME group channel and epoch, and not be bound to a
	// different message — even when pa_group_attachments.message_id IS NULL!).
	for _, msgID := range groupMsgOrder {
		gm := groupMsgByID[msgID]
		if !gm.hasAttachments {
			continue
		}
		attArr, arrErr := decodeStrictJSONArray(gm.attachmentsRaw, "pa_group_messages:"+msgID+".attachments")
		if arrErr != nil {
			return nil, arrErr
		}
		for idx, elem := range attArr {
			var ref string
			switch v := elem.(type) {
			case map[string]any:
				rVal, ok := v["ref"].(string)
				if !ok || rVal == "" {
					return nil, fmt.Errorf("%w: group message %q attachment[%d] missing non-empty string ref", ErrInvalidLegacyData, msgID, idx)
				}
				ref = rVal
			case string:
				if v == "" {
					return nil, fmt.Errorf("%w: group message %q attachment[%d] has empty ref", ErrInvalidLegacyData, msgID, idx)
				}
				ref = v
			default:
				return nil, fmt.Errorf("%w: group message %q attachment[%d] must be object or string", ErrInvalidLegacyData, msgID, idx)
			}
			// Path-forwarded local images ("path:...") are streamed from disk without a pa_group_attachments row (channel-service.ts:652).
			if strings.HasPrefix(ref, "path:") {
				continue
			}
			att, exists := groupAttByID[ref]
			if !exists {
				return nil, fmt.Errorf("%w: group message %q references missing group attachment %q", ErrInvalidLegacyData, msgID, ref)
			}
			if att.channelID != gm.channelID {
				return nil, fmt.Errorf("%w: group message %q (channel %q) references attachment %q owned by different channel %q", ErrInvalidLegacyData, msgID, gm.channelID, ref, att.channelID)
			}
			if att.epoch != gm.epoch {
				return nil, fmt.Errorf("%w: group message %q (epoch %q) references attachment %q owned by different epoch %q", ErrInvalidLegacyData, msgID, gm.epoch, ref, att.epoch)
			}
			// R18-01: Enforce single-message attachment ownership across BOTH explicit SQL message_id
			// bindings AND reverse-linked message_id=NULL bindings!
			if owner, owned := attOwnerByID[ref]; owned && owner != msgID {
				return nil, fmt.Errorf("%w: group message %q references attachment %q already owned by message %q", ErrInvalidLegacyData, msgID, ref, owner)
			}
			attOwnerByID[ref] = msgID
			addMessageAttachment(msgID, ref)
		}
	}

	if len(attIDsByMessage) > 0 {
		msgIDs := make([]string, 0, len(attIDsByMessage))
		for msgID := range attIDsByMessage {
			msgIDs = append(msgIDs, msgID)
		}
		sort.Strings(msgIDs)
		for _, msgID := range msgIDs {
			attIDs := attIDsByMessage[msgID]
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "im_message_attachments", msgID, map[string]any{
				"message_id":     msgID,
				"attachment_ids": attIDs,
			}); err != nil {
				return nil, err
			}
		}
	}

	// 5. PA Channel Entries -> distinct verbatim epoch/dm_lifetime conversations with exact author, root_id, reactions, attachments, and scope-accurate read cursors (P0-05, R2-05, R14-02, R14-04, R14-06, R19-04)!
	type seqMsg struct {
		seq     int64
		msgID   string
		entryID string
		scope   string
		rootID  string
	}
	epochSeqMsgs := map[string][]seqMsg{}

	if legacy.hasTable("pa_channel_entries") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_channel_entries ORDER BY epoch ASC, seq ASC, rowid ASC`, func(r map[string]any) error {
			expected.recordSource("pa_channel_entries")
			entryID := rowString(r, "id")
			if entryID == "" {
				return fmt.Errorf("%w: pa_channel_entries row has empty id", ErrInvalidLegacyData)
			}
			ep := rowString(r, "epoch")
			epInfo, hasEpoch := epochs[ep]
			convID := epInfo.channelID
			if convID == "" {
				// NEVER key by scope ('channel'/'thread'/'background')! Use exact verbatim epoch identity so bots never collide (P0-05, R14-02).
				if ep != "" {
					convID = "pa-epoch:" + ep
				} else {
					convID = "pa-entry-conv:" + entryID
				}
			}
			// R15-01: Reject any DM channel entry colliding with a group channel (explicit or synthesized)!
			if existingKind, exists := convKindByID[convID]; exists && existingKind != "dm" {
				return fmt.Errorf("%w: DM channel entry %q conversation %q collides with existing %q conversation", ErrReconciliationFailed, entryID, convID, existingKind)
			}

			createdAt := rowTimestampStrict(r, "", report, "pa_channel_entries:"+entryID, "created_at")
			if !ensuredConvs[convID] {
				convName := convID
				if hasEpoch && epInfo.botID != "" {
					convName = "dm:" + epInfo.botID
				}
				res, err := tx.ExecContext(ctx, `
					INSERT OR IGNORE INTO main.im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
					VALUES (?, NULL, 'dm', ?, '', NULL, 'local_only', ?, ?)
				`, convID, convName, createdAt, createdAt)
				if err != nil {
					return err
				}
				knownConvs[convID] = true
				convKindByID[convID] = "dm"
				ensuredConvs[convID] = true
				convCreatedAtByID[convID] = createdAt
				convN, _ := res.RowsAffected()
				if convN > 0 {
					report.Counts.IMConversations++
				}
				expected.expectRowInsert("im_conversations", []string{
					"id", "remote_id", "kind", "name", "topic", "dm_key", "sync_state", "created_at", "updated_at",
				}, "id = ?", []any{convID}, convN > 0,
					convID, sql.NullString{}, "dm", convName, "", sql.NullString{}, "local_only", createdAt, createdAt)
				// Ensure owner and bot membership rows exist for this DM conversation (propagate all errors, R2-05).
				resOwnerMem, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO main.im_conversation_members (conversation_id, member_id, role, joined_at) VALUES (?, ?, 'member', ?)`, convID, localOwnerMemberID, createdAt)
				if err != nil {
					return err
				}
				ownerMemN, _ := resOwnerMem.RowsAffected()
				expected.expectRowInsert("im_conversation_members", []string{"conversation_id", "member_id", "role", "joined_at"},
					"conversation_id = ? AND member_id = ?", []any{convID, localOwnerMemberID}, ownerMemN > 0,
					convID, localOwnerMemberID, "member", createdAt)
				if hasEpoch && epInfo.botID != "" {
					if botMem, ok := botMemberByBotID[epInfo.botID]; ok {
						resBotMem, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO main.im_conversation_members (conversation_id, member_id, role, joined_at) VALUES (?, ?, 'member', ?)`, convID, botMem, createdAt)
						if err != nil {
							return err
						}
						botMemN, _ := resBotMem.RowsAffected()
						expected.expectRowInsert("im_conversation_members", []string{"conversation_id", "member_id", "role", "joined_at"},
							"conversation_id = ? AND member_id = ?", []any{convID, botMem}, botMemN > 0,
							convID, botMem, "member", createdAt)
					}
				}
			}

			bodyText, authorKind, authorID, reactionsJSON, attachmentsJSON, parsedBody, bodyErr := extractChannelEntryFields(rowString(r, "body"), rowString(r, "kind"), epInfo.botID, entryID)
			if bodyErr != nil {
				return bodyErr
			}
			// R17-02: Prevent cross-DM/group attachment leakage: a DM channel entry MUST NEVER reference a group attachment!
			if rawAtts, hasAtts := parsedBody["attachments"]; hasAtts && rawAtts != nil {
				attSlice, ok := rawAtts.([]any)
				if !ok {
					return fmt.Errorf("%w: DM channel entry %q attachments must be an array", ErrInvalidLegacyData, entryID)
				}
				for idx, elem := range attSlice {
					var ref string
					switch v := elem.(type) {
					case map[string]any:
						if rVal, ok := v["ref"].(string); ok {
							ref = rVal
						}
					case string:
						ref = v
					default:
						return fmt.Errorf("%w: DM channel entry %q attachment[%d] must be object or string", ErrInvalidLegacyData, entryID, idx)
					}
					if ref != "" {
						if _, isGroupAtt := groupAttByID[ref]; isGroupAtt {
							return fmt.Errorf("%w: DM channel entry %q references group attachment %q", ErrInvalidLegacyData, entryID, ref)
						}
					}
				}
			}
			memberID, err := resolveOrCreateIMMember(ctx, tx, authorKind, authorID, "", botMemberByBotID, knownMembers, expected, report)
			if err != nil {
				return err
			}

			msgID := "pa-entry:" + entryID
			if seenIMMessageIDs[msgID] {
				return fmt.Errorf("%w: duplicate IM message id %q", ErrReconciliationFailed, msgID)
			}
			seenIMMessageIDs[msgID] = true
			rawRoot := rowString(r, "root_id")
			var rootID sql.NullString
			if rawRoot != "" {
				// Map thread root_id to the imported root entry's message ID ("pa-entry:<root_id>")!
				rootID = sql.NullString{String: "pa-entry:" + rawRoot, Valid: true}
			}

			clientMsgID := "legacy-pa-entry:" + entryID
			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.im_messages (
					id, conversation_id, sender_member_id, root_id, client_msg_id,
					body, mentions_json, reactions_json, sync_state, created_at
				) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, 'local_only', ?)
			`, msgID, convID, memberID, rootID, clientMsgID, bodyText, reactionsJSON, createdAt)
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.IMMessages++
			}
			expected.expectRowInsert("im_messages", []string{
				"id", "remote_id", "conversation_id", "sender_member_id", "root_id", "client_msg_id",
				"body", "mentions_json", "reactions_json", "sync_state", "edited_at", "created_at",
			}, "id = ?", []any{msgID}, n > 0,
				msgID, sql.NullString{}, convID, memberID, rootID, clientMsgID, bodyText, "[]", reactionsJSON, "local_only", sql.NullString{}, createdAt)
			// R19-04: Track explicit seq presence (including seq == 0!) so zero-sequence top-level
			// channel entries participate accurately in read cursor projection!
			rawSeqForCursor := rowNullInt(r, "seq")
			entryScope := rowString(r, "scope")
			if ep != "" && rawSeqForCursor.Valid && rawSeqForCursor.Int64 >= 0 {
				epochSeqMsgs[ep] = append(epochSeqMsgs[ep], seqMsg{
					seq:     rawSeqForCursor.Int64,
					msgID:   msgID,
					entryID: entryID,
					scope:   entryScope,
					rootID:  rawRoot,
				})
			}
			// R17-01 & R18-05: Persist COMPLETE structured channel entry payload and ALL explicitly
			// present metadata columns — preserving present zero integers (seq=0, revision=0) and
			// present empty strings (source_key="", etc.) losslessly with exact reconciliation!
			entryMeta := map[string]any{
				"body_payload": parsedBody,
			}
			for _, col := range []string{"epoch", "scope", "kind", "origin_id", "source_key", "attention"} {
				if s, present := rowHasPresentValue(r, col); present {
					entryMeta[col] = s
				}
			}
			if rawSeq := rowNullInt(r, "seq"); rawSeq.Valid {
				entryMeta["seq"] = rawSeq.Int64
			}
			if rev := rowNullInt(r, "revision"); rev.Valid {
				entryMeta["revision"] = rev.Int64
			}
			if attachmentsJSON != "" {
				entryMeta["attachments"] = attachmentsJSON
			}
			for _, extraKey := range []string{"context_items", "composer_document", "receipt", "receiptDetail"} {
				if v, exists := parsedBody[extraKey]; exists {
					entryMeta[extraKey] = v
				}
			}
			if err := saveLegacyMetaPreservePresentTx(ctx, tx, expected, "im_message", msgID, entryMeta); err != nil {
				return err
			}
			expected.recordAccounted("pa_channel_entries")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_channel_entries: %w", err)
		}
	}

	// 6. PA Channel Reads -> scope-accurate im_read_cursors + injective composite metadata keys (R2-05, R14-05, R14-06!)
	if legacy.hasTable("pa_channel_reads") {
		err = legacy.streamRows(ctx, `SELECT * FROM pa_channel_reads`, func(r map[string]any) error {
			expected.recordSource("pa_channel_reads")
			ep := rowString(r, "epoch")
			if ep == "" {
				return fmt.Errorf("%w: pa_channel_reads row has empty epoch", ErrInvalidLegacyData)
			}
			epInfo, ok := epochs[ep]
			convID := epInfo.channelID
			if !ok || convID == "" {
				convID = "pa-epoch:" + ep
			}
			if existingKind, exists := convKindByID[convID]; exists && existingKind != "dm" {
				return fmt.Errorf("%w: DM read cursor epoch %q conversation %q collides with existing %q conversation", ErrReconciliationFailed, ep, convID, existingKind)
			}
			actorKind := rowString(r, "actor_kind")
			actorID := rowString(r, "actor_id")
			var memberID string
			if actorKind != "" {
				var mErr error
				memberID, mErr = resolveOrCreateIMMember(ctx, tx, actorKind, actorID, "", botMemberByBotID, knownMembers, expected, report)
				if mErr != nil {
					return mErr
				}
			} else if actorID == "" || actorID == "owner" || actorID == "owner-local" {
				memberID = localOwnerMemberID
			} else if bm, ok := botMemberByBotID[actorID]; ok {
				memberID = bm
			} else {
				var mErr error
				memberID, mErr = resolveOrCreateIMMember(ctx, tx, "bot", actorID, "", botMemberByBotID, knownMembers, expected, report)
				if mErr != nil {
					return mErr
				}
			}
			readThroughNull := rowNullInt(r, "read_through")
			readThrough := int64(0)
			if readThroughNull.Valid {
				readThrough = readThroughNull.Int64
			}
			scopeKey := rowString(r, "scope_key")

			lastMsgID := ""
			if readThroughNull.Valid {
				if scopeKey == "" || scopeKey == "channel" {
					// Top-level channel cursor: ONLY match top-level channel entries (rootID == "" and scope != "thread" and scope != "background")!
					for _, sm := range epochSeqMsgs[ep] {
						if sm.seq <= readThrough && sm.rootID == "" && sm.scope != "thread" && sm.scope != "background" {
							lastMsgID = sm.msgID
						}
					}
				} else {
					// Thread-specific read cursor: match entries belonging to that thread root!
					for _, sm := range epochSeqMsgs[ep] {
						if sm.seq <= readThrough && (sm.rootID == scopeKey || sm.entryID == scopeKey) {
							lastMsgID = sm.msgID
						}
					}
				}
			}
			if lastMsgID == "" {
				lastMsgID = fmt.Sprintf("seq:%d", readThrough)
			}

			if knownConvs[convID] && (scopeKey == "" || scopeKey == "channel") {
				readAt := convCreatedAtByID[convID]
				if readAt == "" {
					readAt = deterministicEpochFallback
				}
				res, err := tx.ExecContext(ctx, `
					INSERT OR IGNORE INTO main.im_read_cursors (conversation_id, member_id, last_read_message_id, last_read_at, updated_at)
					VALUES (?, ?, ?, ?, ?)
				`, convID, memberID, lastMsgID, readAt, readAt)
				if err != nil {
					return err
				}
				n, _ := res.RowsAffected()
				if n > 0 {
					report.Counts.IMReadCursors++
				}
				expected.expectRowInsert("im_read_cursors", []string{"conversation_id", "member_id", "last_read_message_id", "last_read_at", "updated_at"},
					"conversation_id = ? AND member_id = ?", []any{convID, memberID}, n > 0,
					convID, memberID, lastMsgID, readAt, readAt)
			} else if scopeKey != "" && scopeKey != "channel" {
				if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_thread_read", encodeCompositeKey(convID, scopeKey, memberID), map[string]any{
					"conversation_id":      convID,
					"scope_key":            scopeKey,
					"member_id":            memberID,
					"last_read_message_id": lastMsgID,
					"read_through":         readThrough,
				}); err != nil {
					return err
				}
			}
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "pa_channel_read", encodeCompositeKey(ep, actorID, scopeKey), map[string]any{
				"epoch":                ep,
				"actor_id":             actorID,
				"scope_key":            scopeKey,
				"conversation_id":      convID,
				"last_read_message_id": lastMsgID,
				"read_through":         readThrough,
				"delivered_through":    rowInt(r, 0, "delivered_through"),
				"changed_revision":     rowInt(r, 0, "changed_revision"),
			}); err != nil {
				return err
			}
			expected.recordAccounted("pa_channel_reads")
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("importer: read pa_channel_reads: %w", err)
		}
	}

	return groupAttachments, nil
}

func ensureLegacyIMMember(
	ctx context.Context,
	tx *sql.Tx,
	memID, kind, actorID, actorName string,
	knownMembers map[string]bool,
	expected *reconcileExpectations,
	report *ImportReport,
) (string, error) {
	if knownMembers[memID] {
		return memID, nil
	}
	display := actorName
	if display == "" {
		display = actorID
	}
	handle := sanitizeHandle(display)
	if handle == "" {
		handle = "member-" + actorID
	}
	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO main.im_members (id, locality, remote_id, kind, status, handle, display_name, host_label, is_local, local_bot_id, sync_state, created_at, updated_at)
		VALUES (?, 'local', NULL, ?, 'active', ?, ?, NULL, 1, NULL, 'local_only', ?, ?)
	`, memID, kind, handle, display, deterministicEpochFallback, deterministicEpochFallback)
	if err != nil {
		return "", err
	}
	knownMembers[memID] = true
	n, _ := res.RowsAffected()
	if n > 0 {
		report.Counts.IMMembers++
	}
	expected.expectRowInsert("im_members", []string{
		"id", "locality", "remote_id", "kind", "status", "handle", "display_name", "host_label", "is_local", "local_bot_id", "sync_state", "created_at", "updated_at",
	}, "id = ?", []any{memID}, n > 0,
		memID, "local", sql.NullString{}, kind, "active", handle, display, sql.NullString{}, 1, sql.NullString{}, "local_only", deterministicEpochFallback, deterministicEpochFallback)
	return memID, nil
}

// resolveOrCreateIMMember dispatches strictly on explicit typed identity (actorKind) FIRST, BEFORE
// any legacy human-owner aliases ("owner", "owner-local", "") so a bot whose ID is "owner" ALWAYS
// resolves to its bot member (bot-member:owner) and NEVER to local-owner (R15-03).
func resolveOrCreateIMMember(
	ctx context.Context,
	tx *sql.Tx,
	actorKind, actorID, actorName string,
	botMemberByBotID map[string]string,
	knownMembers map[string]bool,
	expected *reconcileExpectations,
	report *ImportReport,
) (string, error) {
	normKind := strings.ToLower(strings.TrimSpace(actorKind))
	switch normKind {
	case "bot":
		if actorID == "" {
			return "", fmt.Errorf("%w: bot actor has empty actor_id", ErrInvalidLegacyData)
		}
		if memID, ok := botMemberByBotID[actorID]; ok {
			return memID, nil
		}
		return ensureLegacyIMMember(ctx, tx, "legacy-bot-member:"+actorID, "bot", actorID, actorName, knownMembers, expected, report)
	case "owner":
		// R17-03: Owner identity is strictly local-owner ("", "owner", "owner-local"); reject any
		// contradictory explicit non-owner actor_id (e.g. "bot1") rather than fabricating a human member!
		if actorID == "" || actorID == "owner" || actorID == "owner-local" {
			return localOwnerMemberID, nil
		}
		return "", fmt.Errorf("%w: contradictory owner actor_id %q (expected '', 'owner', or 'owner-local')", ErrInvalidLegacyData, actorID)
	case "human", "user":
		if actorID == "" || actorID == "owner" || actorID == "owner-local" {
			return localOwnerMemberID, nil
		}
		return ensureLegacyIMMember(ctx, tx, "legacy-human-member:"+actorID, "human", actorID, actorName, knownMembers, expected, report)
	case "":
		if actorID == "" || actorID == "owner" || actorID == "owner-local" {
			return localOwnerMemberID, nil
		}
		if memID, ok := botMemberByBotID[actorID]; ok {
			return memID, nil
		}
		return ensureLegacyIMMember(ctx, tx, "legacy-member:"+actorID, "human", actorID, actorName, knownMembers, expected, report)
	default:
		return "", fmt.Errorf("%w: unrecognized actor_kind %q for actor_id %q", ErrInvalidLegacyData, actorKind, actorID)
	}
}

func readStrictOptionalIdentityString(obj map[string]any, key, ctxLabel string) (string, bool, error) {
	raw, exists := obj[key]
	if !exists {
		return "", false, nil
	}
	// R19-02: Distinguish absent keys from explicit JSON null — reject explicit null on all identity aliases!
	if raw == nil {
		return "", true, fmt.Errorf("%w: %s.%s must not be null", ErrInvalidLegacyData, ctxLabel, key)
	}
	s, ok := raw.(string)
	if !ok {
		return "", true, fmt.Errorf("%w: %s.%s must be a string", ErrInvalidLegacyData, ctxLabel, key)
	}
	if s == "" {
		return "", true, fmt.Errorf("%w: %s.%s must not be empty string", ErrInvalidLegacyData, ctxLabel, key)
	}
	return s, true, nil
}

// extractChannelEntryFields strictly decodes pa_channel_entries.body as a JSON object with UseNumber()
// (R16-05, R17-05, R17-07), independently validates EVERY supplied identity/author alias field and
// rejects any non-string or contradictory cross-alias / cross-field identity (R16-02, R17-03, R18-02),
// preserves explicitly empty text:"" as "" (never dumping raw JSON into im_messages.body), and returns
// the complete structured JSON object for lossless metadata reconciliation (R17-01).
func extractChannelEntryFields(rawBody, entryKind, epochBotID, entryID string) (text, authorKind, authorID, reactionsJSON, attachmentsJSON string, parsed map[string]any, err error) {
	ctxLabel := "pa_channel_entries:" + entryID + ".body"
	authorKind = "bot"
	authorID = epochBotID
	reactionsJSON = "[]"
	if strings.Contains(strings.ToLower(entryKind), "owner") || strings.Contains(strings.ToLower(entryKind), "user") {
		authorKind = "owner"
		authorID = "owner"
	}
	parsed, pErr := decodeStrictJSONObject(rawBody, ctxLabel)
	if pErr != nil {
		return "", "", "", "", "", nil, pErr
	}

	// R18-02: Independently inspect and validate EVERY kind alias (authorKind, author_kind, actorKind, actor_kind)!
	explicitKind := false
	resolvedKindNorm := ""
	for _, kAlias := range []string{"authorKind", "author_kind", "actorKind", "actor_kind"} {
		val, present, rErr := readStrictOptionalIdentityString(parsed, kAlias, ctxLabel)
		if rErr != nil {
			return "", "", "", "", "", nil, rErr
		}
		if !present {
			continue
		}
		nk := strings.ToLower(strings.TrimSpace(val))
		if nk != "owner" && nk != "human" && nk != "user" && nk != "bot" {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s.%s has unrecognized kind %q", ErrInvalidLegacyData, ctxLabel, kAlias, val)
		}
		if explicitKind && nk != resolvedKindNorm {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory kind aliases (%q vs %s=%q)", ErrInvalidLegacyData, ctxLabel, resolvedKindNorm, kAlias, val)
		}
		authorKind = val
		resolvedKindNorm = nk
		explicitKind = true
	}

	// R18-02: Independently validate 'author' field and check consistency with explicit kind!
	authorVal, hasAuthor, aErr := readStrictOptionalIdentityString(parsed, "author", ctxLabel)
	if aErr != nil {
		return "", "", "", "", "", nil, aErr
	}
	authorImpliedBotID := ""
	if hasAuthor {
		aNorm := strings.ToLower(strings.TrimSpace(authorVal))
		if !explicitKind {
			switch aNorm {
			case "owner", "owner-local":
				authorKind = "owner"
				resolvedKindNorm = "owner"
				explicitKind = true
			case "human", "user":
				authorKind = aNorm
				resolvedKindNorm = aNorm
				explicitKind = true
			case "bot":
				authorKind = "bot"
				resolvedKindNorm = "bot"
				explicitKind = true
			default:
				authorKind = "bot"
				resolvedKindNorm = "bot"
				authorImpliedBotID = authorVal
			}
		} else {
			switch resolvedKindNorm {
			case "owner":
				if authorVal != "owner" && authorVal != "owner-local" {
					return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory authorKind %q and author %q", ErrInvalidLegacyData, ctxLabel, authorKind, authorVal)
				}
			case "bot":
				if aNorm == "owner" || aNorm == "owner-local" || aNorm == "human" || aNorm == "user" {
					return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory authorKind %q and author %q", ErrInvalidLegacyData, ctxLabel, authorKind, authorVal)
				}
				if aNorm != "bot" {
					authorImpliedBotID = authorVal
				}
			case "human", "user":
				// R19-02: Under human/user kind, author MUST be a valid human/user/owner token — reject
				// bot or arbitrary non-human identifiers (e.g. {"authorKind":"human","author":"bot1"})!
				if aNorm != "human" && aNorm != "user" && aNorm != "owner" && aNorm != "owner-local" {
					return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory or ambiguous authorKind %q and author %q", ErrInvalidLegacyData, ctxLabel, authorKind, authorVal)
				}
			}
		}
	}

	// R18-02: Independently inspect and validate EVERY author ID alias (authorId, author_id, actorId, actor_id)!
	explicitAuthorID := ""
	hasAuthorID := false
	for _, idAlias := range []string{"authorId", "author_id", "actorId", "actor_id"} {
		val, present, rErr := readStrictOptionalIdentityString(parsed, idAlias, ctxLabel)
		if rErr != nil {
			return "", "", "", "", "", nil, rErr
		}
		if !present {
			continue
		}
		if hasAuthorID && val != explicitAuthorID {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory author ID aliases (%q vs %s=%q)", ErrInvalidLegacyData, ctxLabel, explicitAuthorID, idAlias, val)
		}
		explicitAuthorID = val
		hasAuthorID = true
	}

	// R18-02: Independently inspect and validate botId / bot_id aliases!
	explicitBotID := ""
	hasBotID := false
	for _, bAlias := range []string{"botId", "bot_id"} {
		val, present, rErr := readStrictOptionalIdentityString(parsed, bAlias, ctxLabel)
		if rErr != nil {
			return "", "", "", "", "", nil, rErr
		}
		if !present {
			continue
		}
		if hasBotID && val != explicitBotID {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory bot ID aliases (%q vs %s=%q)", ErrInvalidLegacyData, ctxLabel, explicitBotID, bAlias, val)
		}
		explicitBotID = val
		hasBotID = true
	}

	normKind := strings.ToLower(strings.TrimSpace(authorKind))
	// R16-02 & R17-03 & R18-02: Enforce cross-field identity consistency without ever leaking inherited epochBotID!
	switch normKind {
	case "owner":
		if hasBotID {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s pairs owner identity with top-level botId %q", ErrInvalidLegacyData, ctxLabel, explicitBotID)
		}
		authorID = "owner"
		if hasAuthorID {
			if explicitAuthorID != "owner" && explicitAuthorID != "owner-local" {
				return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory owner authorId %q", ErrInvalidLegacyData, ctxLabel, explicitAuthorID)
			}
			authorID = explicitAuthorID
		}
	case "human", "user":
		if hasBotID {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s pairs %s identity with top-level botId %q", ErrInvalidLegacyData, ctxLabel, normKind, explicitBotID)
		}
		authorID = ""
		if hasAuthor {
			aNorm := strings.ToLower(strings.TrimSpace(authorVal))
			if aNorm == "owner" || aNorm == "owner-local" {
				// R19-02: When author explicitly asserts owner identity, reject any non-owner explicit authorId/actor_id!
				if hasAuthorID && explicitAuthorID != "owner" && explicitAuthorID != "owner-local" {
					return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory author %q and authorId %q", ErrInvalidLegacyData, ctxLabel, authorVal, explicitAuthorID)
				}
				authorID = authorVal
			}
		}
		if hasAuthorID {
			authorID = explicitAuthorID
		}
	case "bot":
		if hasBotID && hasAuthorID && explicitBotID != explicitAuthorID {
			return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory botId %q and authorId %q", ErrInvalidLegacyData, ctxLabel, explicitBotID, explicitAuthorID)
		}
		if authorImpliedBotID != "" {
			if hasBotID && authorImpliedBotID != explicitBotID {
				return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory author %q and botId %q", ErrInvalidLegacyData, ctxLabel, authorImpliedBotID, explicitBotID)
			}
			if hasAuthorID && authorImpliedBotID != explicitAuthorID {
				return "", "", "", "", "", nil, fmt.Errorf("%w: %s has contradictory author %q and authorId %q", ErrInvalidLegacyData, ctxLabel, authorImpliedBotID, explicitAuthorID)
			}
			authorID = authorImpliedBotID
		}
		if hasBotID {
			authorID = explicitBotID
		} else if hasAuthorID {
			authorID = explicitAuthorID
		}
	default:
		authorID = ""
		if hasAuthorID {
			authorID = explicitAuthorID
		}
	}

	if rx, ok := parsed["reactions"]; ok && rx != nil {
		if b, err := json.Marshal(rx); err == nil {
			reactionsJSON = string(b)
		}
	}
	if att, ok := parsed["attachments"]; ok && att != nil {
		if b, err := json.Marshal(att); err == nil {
			attachmentsJSON = string(b)
		}
	}

	// R17-01: Preserve explicit text:"" as "" (NEVER fall back to dumping the raw JSON object into im_messages.body!).
	if rawText, hasText := parsed["text"]; hasText {
		if s, ok := rawText.(string); ok {
			return s, authorKind, authorID, reactionsJSON, attachmentsJSON, parsed, nil
		}
		if rawText != nil {
			return "", "", "", "", "", nil, fmt.Errorf("%w: channel entry %q has non-string text field", ErrInvalidLegacyData, entryID)
		}
	}
	for _, k := range []string{"body", "message", "question", "title", "summary"} {
		if v, exists := parsed[k]; exists {
			if s, ok := v.(string); ok {
				return s, authorKind, authorID, reactionsJSON, attachmentsJSON, parsed, nil
			}
		}
	}
	return "", authorKind, authorID, reactionsJSON, attachmentsJSON, parsed, nil
}

// importTranslations faithfully maps actual TS TranslationRecord (packages/shared/src/translation.ts:50),
// where `text` is translated output and `sourceText` is source text, preserving sourceDocument,
// translatedDocument, cache_key, and remote_after_sequence while cascade-skipping session-scoped
// translations for retention-pruned sessions (P0-06, P0-2b).
func importTranslations(ctx context.Context, legacy *legacyReader, tx *sql.Tx, prunedSessions map[string]bool, expected *reconcileExpectations, report *ImportReport) error {
	importTable := func(tableName, scopeKind, scopeCol string) error {
		if !legacy.hasTable(tableName) {
			return nil
		}
		return legacy.streamRows(ctx, `SELECT * FROM `+tableName, func(r map[string]any) error {
			expected.recordSource(tableName)
			id := rowString(r, "id")
			if id == "" {
				return fmt.Errorf("%w: %s row has empty id", ErrInvalidLegacyData, tableName)
			}
			scopeID := rowString(r, scopeCol)
			if scopeID == "" {
				return fmt.Errorf("%w: %s row %q has empty %s", ErrInvalidLegacyData, tableName, id, scopeCol)
			}
			if scopeKind == "session" && prunedSessions[scopeID] {
				report.Pruned.Translations++
				expected.recordAccounted(tableName)
				return nil
			}
			cacheKey := rowString(r, "cache_key")
			rec, recErr := parseTranslationRecordJSON(rowString(r, "record_json"), tableName+":"+id+".record_json")
			if recErr != nil {
				return recErr
			}
			reqID := cacheKey
			if reqID == "" {
				reqID = rec.RequestID
			}
			if reqID == "" {
				reqID = id
			}
			purpose := rec.Purpose
			if purpose == "" {
				purpose = "read"
			}
			var srcID sql.NullString
			if rec.SourceID != "" {
				srcID = sql.NullString{String: rec.SourceID, Valid: true}
			}
			createdAt := rowTimestampStrict(r, "", report, tableName+":"+id, "created_at")

			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.translations (
					id, scope_kind, scope_id, request_id, purpose, source_id,
					source_text, translated_text, target_language, agent_id, model, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`, id, scopeKind, scopeID, reqID, purpose, srcID,
				rec.SourceText, rec.TranslatedText, rec.TargetLanguage, rec.AgentID, rec.Model, createdAt)
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.Translations++
			}
			expected.expectRowInsert("translations", []string{
				"id", "scope_kind", "scope_id", "request_id", "purpose", "source_id",
				"source_text", "translated_text", "target_language", "agent_id", "model", "created_at",
			}, "id = ?", []any{id}, n > 0,
				id, scopeKind, scopeID, reqID, purpose, srcID,
				rec.SourceText, rec.TranslatedText, rec.TargetLanguage, rec.AgentID, rec.Model, createdAt)
			// Preserve sourceDocument, translatedDocument, and cache_key losslessly with exact reconciliation (R14-06)!
			if err := saveLegacyMetaExactReconciledTx(ctx, tx, expected, "translation", id, map[string]any{
				"cache_key":          cacheKey,
				"sourceDocument":     rec.SourceDocument,
				"translatedDocument": rec.TranslatedDocument,
			}); err != nil {
				return err
			}
			expected.recordAccounted(tableName)
			return nil
		})
	}

	if err := importTable("translation_results", "session", "session_id"); err != nil {
		return err
	}
	if err := importTable("im_translation_results", "im", "scope_id"); err != nil {
		return err
	}

	importPrefTable := func(tableName, scopeKind, scopeCol string) error {
		if !legacy.hasTable(tableName) {
			return nil
		}
		return legacy.streamRows(ctx, `SELECT * FROM `+tableName, func(r map[string]any) error {
			expected.recordSource(tableName)
			scopeID := rowString(r, scopeCol)
			if scopeID == "" {
				return fmt.Errorf("%w: %s row has empty %s", ErrInvalidLegacyData, tableName, scopeCol)
			}
			if scopeKind == "session" && prunedSessions[scopeID] {
				expected.recordAccounted(tableName)
				return nil
			}
			stateObj := map[string]any{
				"enabled":  rowBoolInt(r, "enabled") != 0,
				"revision": rowInt(r, 0, "revision"),
			}
			if ras := rowNullInt(r, "remote_after_sequence"); ras.Valid {
				stateObj["remote_after_sequence"] = ras.Int64
			}
			payload, _ := json.Marshal(stateObj)
			prefKey := "translation_state:" + scopeKind + ":" + scopeID
			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO main.config (key, value, updated_at)
				VALUES (?, ?, datetime('now'))
			`, prefKey, string(payload))
			if err != nil {
				return err
			}
			n, _ := res.RowsAffected()
			if n > 0 {
				report.Counts.Settings++
			}
			expected.expectRowInsert("config", []string{"key", "value"}, "key = ?", []any{prefKey}, n > 0, prefKey, string(payload))
			expected.recordAccounted(tableName)
			return nil
		})
	}
	if err := importPrefTable("session_translation_preferences", "session", "session_id"); err != nil {
		return err
	}
	return importPrefTable("im_translation_preferences", "im", "scope_id")
}

type legacyTranslationPayload struct {
	RequestID          string
	Purpose            string
	SourceID           string
	SourceText         string
	TranslatedText     string
	TargetLanguage     string
	AgentID            string
	Model              string
	SourceDocument     any
	TranslatedDocument any
}

// parseTranslationRecordJSON matches packages/shared/src/translation.ts:50 verbatim:
// `text` IS the translated output (NOT source fallback!), `sourceText` is the source text (P0-06).
// Strictly decodes a single JSON object with zero fallback-to-raw-text on malformed JSON (R16-05).
func parseTranslationRecordJSON(raw, ctxLabel string) (legacyTranslationPayload, error) {
	m, err := decodeStrictJSONObject(raw, ctxLabel)
	if err != nil {
		return legacyTranslationPayload{}, err
	}
	get := func(keys ...string) string {
		for _, k := range keys {
			if s, ok := m[k].(string); ok && s != "" {
				return s
			}
		}
		return ""
	}
	return legacyTranslationPayload{
		RequestID:          get("requestId", "request_id"),
		Purpose:            get("purpose"),
		SourceID:           get("sourceId", "source_id"),
		SourceText:         get("sourceText", "source_text"),
		TranslatedText:     get("text", "translatedText", "translated_text", "translation"),
		TargetLanguage:     get("targetLanguage", "target_language"),
		AgentID:            get("agentId", "agent_id"),
		Model:              get("model"),
		SourceDocument:     m["sourceDocument"],
		TranslatedDocument: m["translatedDocument"],
	}, nil
}

func normalizeImportedInboxSourceKind(raw string) string {
	switch strings.TrimSpace(raw) {
	case "session.question", "session.approval", "system.repair",
		"system.pairing", "product.update", "schedule.confirmation":
		return strings.TrimSpace(raw)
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

func normalizeImportedInboxStatus(raw string, terminal bool) string {
	switch strings.TrimSpace(raw) {
	case "resolved", "rejected", "cancelled", "expired":
		return strings.TrimSpace(raw)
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

func synthesizeImportedInboxDisplay(id, sourceKind string, payloadObj map[string]any, skipVer sql.NullString) string {
	pickStr := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := payloadObj[k].(string); ok && v != "" {
				return v
			}
		}
		return ""
	}
	var out map[string]any
	switch sourceKind {
	case "session.question":
		iid := pickStr("interaction_id")
		if iid == "" {
			iid = id
		}
		out = map[string]any{"kind": "session.question", "interaction_id": iid}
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
		out = map[string]any{"kind": "session.approval", "interaction_id": iid, "category": cat}
	case "system.pairing":
		rid := pickStr("request_id")
		if rid == "" {
			rid = id
		}
		out = map[string]any{"kind": "system.pairing", "request_id": rid}
	case "schedule.confirmation":
		cid := pickStr("confirmation_id")
		if cid == "" {
			cid = id
		}
		csid := pickStr("control_session_id", "session_id")
		if csid == "" {
			csid = id
		}
		out = map[string]any{"kind": "schedule.confirmation", "confirmation_id": cid, "control_session_id": csid}
	case "product.update":
		prod := pickStr("product")
		if prod != "gian" && prod != "integration" {
			prod = "gian"
		}
		tid := pickStr("target_id")
		if tid == "" {
			tid = id
		}
		ver := pickStr("version")
		if ver == "" {
			ver = "unknown"
		}
		ch := pickStr("channel")
		if ch == "" {
			ch = "stable"
		}
		phase := pickStr("phase")
		switch phase {
		case "available", "downloaded", "failed":
		default:
			phase = "available"
		}
		var skipped any
		if skipVer.Valid {
			skipped = skipVer.String
		}
		out = map[string]any{
			"kind":            "product.update",
			"product":         prod,
			"target_id":       tid,
			"version":         ver,
			"channel":         ch,
			"phase":           phase,
			"skipped_version": skipped,
		}
	default:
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
		out = map[string]any{"kind": "system.repair", "scope": scope, "subject_id": sub}
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func importInboxItems(ctx context.Context, legacy *legacyReader, tx *sql.Tx, expected *reconcileExpectations, report *ImportReport) error {
	if !legacy.hasTable("inbox_items") {
		return nil
	}
	return legacy.streamRows(ctx, `SELECT * FROM inbox_items`, func(r map[string]any) error {
		expected.recordSource("inbox_items")
		id := rowString(r, "id")
		if id == "" {
			return fmt.Errorf("%w: inbox_items row has empty id", ErrInvalidLegacyData)
		}
		rawKind := rowString(r, "source_kind", "kind")
		sourceKind := normalizeImportedInboxSourceKind(rawKind)
		rawStatus := rowString(r, "status")
		readAt := rowNullTimestampStrict(r, report, "inbox_items:"+id, "read_at")
		closedAt := rowNullTimestampStrict(r, report, "inbox_items:"+id, "closed_at")
		readFlag := rowBoolInt(r, "read", "read_at")
		terminal := rowBoolInt(r, "terminal", "closed_at")
		status := normalizeImportedInboxStatus(rawStatus, terminal != 0)
		targetJSON := `{"type":"unavailable","reason":"unknown"}`
		if rawTarget, hasTarget := rowHasPresentValue(r, "target_json"); hasTarget {
			if _, tErr := decodeStrictJSONObject(rawTarget, "inbox_items:"+id+".target_json"); tErr != nil {
				return tErr
			}
			if storage.ValidateInboxTarget(json.RawMessage(strings.TrimSpace(rawTarget))) == nil {
				targetJSON = rawTarget
			}
		}

		// P0-07 & R2-13 & R15-06 & R15-07 & R16-05: Strictly decode JSON object payload (rejecting
		// whitespace-only, null, array, primitive, malformed JSON, and trailing tokens!) and preserve
		// verbatim source_key/candidate/skipped identifiers without TrimSpace!
		payloadObj, pErr := decodeOptionalStrictJSONObject(r, "inbox_items:"+id+".payload", "payload_json", "display_json")
		if pErr != nil {
			return pErr
		}
		title := rowString(r, "title")
		if title != "" {
			payloadObj["title"] = title
		}
		summary := rowString(r, "summary")
		if summary != "" {
			payloadObj["summary"] = summary
		}
		inboxMeta := map[string]any{}
		if rawKind != "" && rawKind != sourceKind {
			inboxMeta["original_kind"] = rawKind
		}
		for _, k := range []string{"source_key", "candidate_version", "candidate_channel", "skipped_channel"} {
			if s := rowString(r, k); s != "" {
				inboxMeta[k] = s
			}
		}
		if closedAt.Valid {
			inboxMeta["closed_at"] = closedAt.String
		}
		for _, k := range []string{"read_generation", "notified_generation", "source_epoch", "tombstone"} {
			if n := rowNullInt(r, k); n.Valid {
				inboxMeta[k] = n.Int64
			}
		}
		if len(inboxMeta) > 0 {
			payloadObj["_legacy_inbox"] = inboxMeta
		}
		payloadBytes, _ := json.Marshal(payloadObj)
		gen := rowInt(r, 1, "generation")
		if gen < 1 {
			gen = 1
		}
		rev := rowInt(r, 1, "revision")
		if rev < 1 {
			rev = 1
		}
		skipVer := rowNullString(r, "skipped_version")
		createdAt := rowTimestampStrict(r, "", report, "inbox_items:"+id, "created_at")
		updatedAt := rowTimestampStrict(r, createdAt, report, "inbox_items:"+id, "updated_at")

		unread := 1
		var readGen sql.NullInt64
		if readFlag != 0 {
			unread = 0
			if !readAt.Valid || strings.TrimSpace(readAt.String) == "" {
				readAt = sql.NullString{String: updatedAt, Valid: true}
			}
			readGen = sql.NullInt64{Int64: int64(gen), Valid: true}
		} else {
			readAt = sql.NullString{}
		}
		if status == "pending" {
			closedAt = sql.NullString{}
		} else if !closedAt.Valid || strings.TrimSpace(closedAt.String) == "" {
			closedAt = sql.NullString{String: updatedAt, Valid: true}
		}

		displayJSON := synthesizeImportedInboxDisplay(id, sourceKind, payloadObj, skipVer)
		actionsJSON := "[]"
		legacyPayload := sql.NullString{String: string(payloadBytes), Valid: true}

		res, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO main.inbox_items (
				id, source_kind, status, generation, revision, unread, read_at, read_generation,
				title, summary, target_json, display_json, actions_json,
				skipped_version, legacy_payload_json, created_at, updated_at, closed_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, id, sourceKind, status, gen, rev, unread, readAt, readGen,
			title, summary, targetJSON, displayJSON, actionsJSON,
			skipVer, legacyPayload, createdAt, updatedAt, closedAt)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			report.Counts.InboxItems++
		}
		expected.expectRowInsert("inbox_items", []string{
			"id", "source_kind", "status", "generation", "revision", "unread", "read_at", "read_generation",
			"title", "summary", "target_json", "display_json", "actions_json",
			"skipped_version", "legacy_payload_json", "created_at", "updated_at", "closed_at",
		}, "id = ?", []any{id}, n > 0,
			id, sourceKind, status, gen, rev, unread, readAt, readGen,
			title, summary, targetJSON, displayJSON, actionsJSON,
			skipVer, legacyPayload, createdAt, updatedAt, closedAt)
		expected.recordAccounted("inbox_items")
		return nil
	})
}

func sanitizeHandle(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-")
}
