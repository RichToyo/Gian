package translate

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

const (
	ScopeSession = "session"
	ScopeIM      = "im"

	PurposeSend = "send"
	PurposeRead = "read"

	PromptVersion   = 1
	MaxRequestIDLen = 128
	MaxSourceIDLen  = 256
	MaxTextChars    = 120_000
	MaxActiveJobs   = 4
	MaxQueuedJobs   = 32

	MaxComposerDocumentSegments  = 256
	MaxComposerDocumentTextBytes = 256 * 1024
	MaxComposerRefLabelChars     = 200

	configRevisionKey       = "translation.config_revision"
	translationDocKeyPrefix = "translation_doc:"
	legacyTransMetaPrefix   = "import.legacy_meta.translation."
)

// SafeError carries a strictly sanitized public HTTP error message (never leaking secrets/bodies, P0-12).
type SafeError struct {
	Status  int
	Message string
}

func (e *SafeError) Error() string { return e.Message }

var (
	ErrNotFound          = errors.New("Scope not found.")
	ErrInvalid           = errors.New("Invalid translation request.")
	ErrNotConfigured     = errors.New("Choose a translation Agent, model and languages in Settings first.")
	ErrKeyNotConfigured  = errors.New("Configure an OpenAI API key first.")
	ErrKeyStoreUnavail   = errors.New("Secure storage is unavailable.")
	ErrConfigChanged     = errors.New("Translation settings changed. Try again.")
	ErrRequestCanceled   = errors.New("Translation cancelled.")
	ErrProviderUnavail   = errors.New("Translation provider is unavailable.")
	ErrLocalAgentUnavail = &SafeError{Status: http.StatusServiceUnavailable, Message: "Local agent translation runtime is unavailable."}
	ErrQueueFull         = errors.New("Too many translation requests in flight.")
)

// ComposerSegment matches packages/shared/src/context.ts ComposerTextSegment | ComposerReferenceSegment verbatim (R2-06).
// Pointer fields distinguish omitted JSON properties from empty strings so NormalizeComposerDocument
// matches real @gian/shared normalizeComposerDocument semantics exactly.
type ComposerSegment struct {
	Type          string  `json:"type"` // "text" | "reference"
	Text          *string `json:"text,omitempty"`
	ID            *string `json:"id,omitempty"`
	ReferenceType *string `json:"referenceType,omitempty"` // "attachment" | "context"
	Label         *string `json:"label,omitempty"`
	Kind          *string `json:"kind,omitempty"` // "file" | "session"

	// invalidJSON records strict JSON schema mismatches (e.g., explicit "kind": null) so
	// NormalizeComposerDocument rejects them identically to JS undefined-vs-null checks.
	invalidJSON bool
}

// TextSegment constructs a valid ComposerTextSegment.
func TextSegment(text string) ComposerSegment {
	return ComposerSegment{Type: "text", Text: &text}
}

// ReferenceSegment constructs a valid ComposerReferenceSegment.
func ReferenceSegment(id, refType, label, kind string) ComposerSegment {
	seg := ComposerSegment{
		Type:          "reference",
		ID:            &id,
		ReferenceType: &refType,
		Label:         &label,
	}
	if kind != "" {
		seg.Kind = &kind
	}
	return seg
}

func (s *ComposerSegment) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil || raw == nil {
		return errors.New("segment must be an object")
	}
	*s = ComposerSegment{}

	parseReqString := func(key string) (*string, bool) {
		v, ok := raw[key]
		if !ok {
			return nil, false
		}
		trimmed := strings.TrimSpace(string(v))
		if trimmed == "null" {
			return nil, false
		}
		var out string
		if err := json.Unmarshal(v, &out); err != nil {
			return nil, false
		}
		return &out, true
	}

	typPtr, ok := parseReqString("type")
	if !ok {
		s.invalidJSON = true
		return nil
	}
	s.Type = *typPtr

	switch s.Type {
	case "text":
		txt, ok := parseReqString("text")
		if !ok {
			s.invalidJSON = true
			return nil
		}
		s.Text = txt
	case "reference":
		idPtr, ok1 := parseReqString("id")
		rtPtr, ok2 := parseReqString("referenceType")
		lblPtr, ok3 := parseReqString("label")
		if !ok1 || !ok2 || !ok3 {
			s.invalidJSON = true
			return nil
		}
		s.ID = idPtr
		s.ReferenceType = rtPtr
		s.Label = lblPtr
		if _, hasKind := raw["kind"]; hasKind {
			kPtr, okK := parseReqString("kind")
			if !okK {
				// Reject explicit "kind": null or non-string kind just like TS raw.kind !== undefined!
				s.invalidJSON = true
				return nil
			}
			s.Kind = kPtr
		}
	default:
		s.invalidJSON = true
	}
	return nil
}

// ComposerDocument matches packages/shared/src/context.ts ComposerDocument verbatim (R2-06).
type ComposerDocument struct {
	Version  int               `json:"version"`
	Segments []ComposerSegment `json:"segments"`
}

// ComposerDocumentUserText ports packages/shared/src/context.ts composerDocumentUserText verbatim:
// returns user-authored text segments ONLY (never injecting reference chip labels, R2-06).
func ComposerDocumentUserText(doc *ComposerDocument) string {
	if doc == nil {
		return ""
	}
	var b strings.Builder
	for _, seg := range doc.Segments {
		if seg.Type == "text" && seg.Text != nil {
			b.WriteString(*seg.Text)
		}
	}
	return b.String()
}

func utf16Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

func sliceUTF16(s string, maxUnits int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= maxUnits {
		return s
	}
	return string(utf16.Decode(units[:maxUnits]))
}

// NormalizeComposerDocument ports packages/shared/src/context.ts normalizeComposerDocument verbatim (R2-06).
func NormalizeComposerDocument(doc *ComposerDocument) (*ComposerDocument, error) {
	if doc == nil {
		return nil, nil
	}
	if doc.Version != 1 || doc.Segments == nil || len(doc.Segments) > MaxComposerDocumentSegments {
		return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
	}
	segments := make([]ComposerSegment, 0, len(doc.Segments))
	type refIdentity struct {
		referenceType string
		label         string
		kind          string
	}
	refsByID := make(map[string]refIdentity)
	textBytes := 0
	for _, raw := range doc.Segments {
		if raw.invalidJSON {
			return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
		}
		switch raw.Type {
		case "text":
			if raw.Text == nil {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			txt := *raw.Text
			textBytes += len(txt)
			if textBytes > MaxComposerDocumentTextBytes {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			if txt == "" {
				continue
			}
			if len(segments) > 0 && segments[len(segments)-1].Type == "text" && segments[len(segments)-1].Text != nil {
				merged := *segments[len(segments)-1].Text + txt
				segments[len(segments)-1].Text = &merged
			} else {
				segments = append(segments, TextSegment(txt))
			}
		case "reference":
			if raw.ID == nil || raw.ReferenceType == nil || raw.Label == nil {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			idVal := *raw.ID
			rtVal := *raw.ReferenceType
			kindVal := ""
			if raw.Kind != nil {
				kindVal = *raw.Kind
				if kindVal != "file" && kindVal != "session" {
					return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
				}
			}
			idUTF16Len := utf16Len(idVal)
			if idUTF16Len == 0 || idUTF16Len > 128 || (rtVal != "attachment" && rtVal != "context") {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			collapsed := strings.Join(strings.Fields(*raw.Label), " ")
			if collapsed == "" {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			if utf16Len(collapsed) > MaxComposerRefLabelChars {
				collapsed = sliceUTF16(collapsed, MaxComposerRefLabelChars)
			}
			idObj := refIdentity{referenceType: rtVal, label: collapsed, kind: kindVal}
			if prev, exists := refsByID[idVal]; exists && prev != idObj {
				return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
			}
			refsByID[idVal] = idObj
			segments = append(segments, ReferenceSegment(idVal, rtVal, collapsed, kindVal))
		default:
			return nil, &SafeError{Status: http.StatusBadRequest, Message: "Invalid translation document"}
		}
	}
	return &ComposerDocument{Version: 1, Segments: segments}, nil
}

// TranslationRecord matches packages/shared/src/translation.ts TranslationRecord verbatim (P1-05, P0-06).
type TranslationRecord struct {
	ID                 string            `json:"id"`
	SessionID          string            `json:"sessionId"`
	SourceText         string            `json:"sourceText"`
	Text               string            `json:"text"`
	TargetLanguage     string            `json:"targetLanguage"`
	AgentID            string            `json:"agentId"`
	Model              string            `json:"model"`
	Purpose            string            `json:"purpose"` // "send" | "read"
	SourceID           string            `json:"sourceId,omitempty"`
	SourceDocument     *ComposerDocument `json:"sourceDocument,omitempty"`
	TranslatedDocument *ComposerDocument `json:"translatedDocument,omitempty"`
}

// ScopeState is returned by GET /api/{sessions|im}/{id}/translation/state.
type ScopeState struct {
	Enabled        bool                           `json:"enabled"`
	Revision       int                            `json:"revision"`
	ConfigRevision int64                          `json:"configRevision"`
	Results        []TranslationRecord            `json:"results"`
	Preferences    storage.TranslationPreferences `json:"preferences"`
	Automatic      map[string]any                 `json:"automatic"`
}

// TranslateRequest represents a translation request submitted for a session or IM channel.
type TranslateRequest struct {
	ScopeKind string
	ScopeID   string
	RequestID string
	Text      string
	Purpose   string // "send" | "read"
	SourceID  string
	Document  *ComposerDocument
}

type persistedScopeState struct {
	Enabled  bool `json:"enabled"`
	Revision int  `json:"revision"`
}

type jobSubscriber struct {
	cancelCh chan struct{}
	canceled bool
}

// reqReservation tracks an active Translate request from initial admission through
// pre-job broker key retrieval and job binding, preventing cancel-vs-broker races (R2-07).
type reqReservation struct {
	jobKey   string
	canceled bool
	cancelCh chan struct{}
}

type inflightJob struct {
	cacheKey  string
	scopeKey  string
	cancelGen int64
	canceled  bool
	done      chan struct{}
	cancel    context.CancelFunc
	users     map[string]*jobSubscriber
	rec       TranslationRecord
	err       error
}

// ServiceDeps holds constructor-injected dependencies for the translation service.
type ServiceDeps struct {
	DB             *sqlite.DB
	Keys           KeyStore
	Provider       Provider
	LocalAgent     LocalAgentTranslator
	IMScopeChecker func(ctx context.Context, scopeID string) bool
	Bus            *bus.Bus
	WSHub          *ws.Hub
}

// Service manages session and IM translation state, content-keyed cached translation results,
// Desktop Remote Broker key access, bounded concurrency, and generation-checked cancellation.
type Service struct {
	db             *sqlite.DB
	keys           KeyStore
	provider       Provider
	localAgent     LocalAgentTranslator
	imScopeChecker func(ctx context.Context, scopeID string) bool
	bus            *bus.Bus
	wsHub          *ws.Hub

	writeMu sync.Mutex

	// Bounded concurrency semaphores matching TS MAX_ACTIVE_JOBS=4, MAX_QUEUED_JOBS=32 (P1-06).
	activeSem chan struct{}
	queueSem  chan struct{}

	mu           sync.Mutex
	jobs         map[string]*inflightJob    // keyed by scopeKind\x00scopeID\x00cacheKey
	reservations map[string]*reqReservation // keyed by scopeKind\x00scopeID\x00requestID
	scopeCancels map[string]int64           // monotonic cancel generation per scope (P1-06)
}

// NewService creates a translation Service.
func NewService(deps ServiceDeps) *Service {
	prov := deps.Provider
	if prov == nil {
		prov = NewOpenAIProvider(DefaultOpenAIBaseURL, nil)
	}
	return &Service{
		db:             deps.DB,
		keys:           deps.Keys,
		provider:       prov,
		localAgent:     deps.LocalAgent,
		imScopeChecker: deps.IMScopeChecker,
		bus:            deps.Bus,
		wsHub:          deps.WSHub,
		activeSem:      make(chan struct{}, MaxActiveJobs),
		queueSem:       make(chan struct{}, MaxActiveJobs+MaxQueuedJobs),
		jobs:           make(map[string]*inflightJob),
		reservations:   make(map[string]*reqReservation),
		scopeCancels:   make(map[string]int64),
	}
}

// ConfigRevision returns the durably persisted translation config revision (P1-07).
func (s *Service) ConfigRevision(ctx context.Context) int64 {
	if s.db == nil {
		return 1
	}
	raw, ok, err := s.db.Settings().GetRaw(ctx, configRevisionKey)
	if err != nil || !ok {
		return 1
	}
	v, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || v < 1 {
		return 1
	}
	return v
}

// BumpConfigRevision atomically increments and persists the translation config revision inside
// the same serialized SQLite write transaction used by transactional settings patches, ensuring
// concurrent standalone and transactional bumps are strictly linearizable (P1-07, R2-08).
func (s *Service) BumpConfigRevision(ctx context.Context) (int64, error) {
	if s.db == nil {
		return 1, nil
	}
	var next int64 = 1
	type settingsPatchWithHook interface {
		PatchWithHook(context.Context, map[string]any, func(*sql.Tx) error) (storage.SystemConfig, error)
	}
	if atomicSettings, ok := s.db.Settings().(settingsPatchWithHook); ok {
		_, err := atomicSettings.PatchWithHook(ctx, map[string]any{}, func(tx *sql.Tx) error {
			var bumpErr error
			next, bumpErr = s.BumpConfigRevisionTx(ctx, tx)
			return bumpErr
		})
		if err != nil {
			return next, err
		}
		return next, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return 1, fmt.Errorf("begin translation config revision tx: %w", err)
	}
	next, err = s.BumpConfigRevisionTx(ctx, tx)
	if err != nil {
		_ = tx.Rollback()
		return next, err
	}
	if err := tx.Commit(); err != nil {
		return next, fmt.Errorf("commit translation config revision: %w", err)
	}
	return next, nil
}

// BumpConfigRevisionTx increments and persists the translation config revision inside an
// existing SQLite write transaction so settings + revision commit or roll back atomically (R2-08).
func (s *Service) BumpConfigRevisionTx(ctx context.Context, tx *sql.Tx) (int64, error) {
	if tx == nil {
		return s.BumpConfigRevision(ctx)
	}
	var cur int64 = 1
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, configRevisionKey).Scan(&raw); err == nil {
		if v, pErr := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); pErr == nil && v >= 1 {
			cur = v
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return cur, fmt.Errorf("read translation config revision: %w", err)
	}
	next := cur + 1
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, configRevisionKey, strconv.FormatInt(next, 10)); err != nil {
		return cur, fmt.Errorf("persist translation config revision: %w", err)
	}
	return next, nil
}

// KeyConfigured checks whether an API key is stored in the Desktop Remote Broker.
func (s *Service) KeyConfigured(ctx context.Context) (bool, error) {
	if s.keys == nil || !s.keys.Available() {
		return false, ErrKeyStoreUnavail
	}
	key, err := s.keys.TranslationKeyGet(ctx)
	if err != nil {
		return false, ErrKeyStoreUnavail
	}
	return key != nil && strings.TrimSpace(*key) != "", nil
}

// SetKey stores or clears (nil) the API key via the Desktop Remote Broker.
func (s *Service) SetKey(ctx context.Context, key *string) (bool, error) {
	if s.keys == nil || !s.keys.Available() {
		return false, ErrKeyStoreUnavail
	}
	var cleaned *string
	if key != nil {
		trimmed := strings.TrimSpace(*key)
		if trimmed == "" || len(*key) > 4096 || strings.ContainsAny(*key, "\r\n") {
			return false, &SafeError{Status: http.StatusBadRequest, Message: "Invalid API key."}
		}
		cleaned = &trimmed
	}
	if err := s.keys.TranslationKeySet(ctx, cleaned); err != nil {
		return false, &SafeError{Status: http.StatusServiceUnavailable, Message: "Could not update secure storage."}
	}
	if _, err := s.BumpConfigRevision(ctx); err != nil {
		return false, &SafeError{Status: http.StatusInternalServerError, Message: "Could not persist translation configuration revision."}
	}
	return cleaned != nil, nil
}

// ListOpenAIModels retrieves text-capable models from OpenAI using the stored key (503 on error, P1-07).
func (s *Service) ListOpenAIModels(ctx context.Context) ([]string, error) {
	if s.keys == nil || !s.keys.Available() {
		return nil, &SafeError{Status: http.StatusServiceUnavailable, Message: "Secure storage is unavailable."}
	}
	key, err := s.keys.TranslationKeyGet(ctx)
	if err != nil {
		return nil, &SafeError{Status: http.StatusServiceUnavailable, Message: "Secure storage is unavailable."}
	}
	if key == nil || strings.TrimSpace(*key) == "" {
		return nil, &SafeError{Status: http.StatusServiceUnavailable, Message: "Could not retrieve the OpenAI model catalog."}
	}
	if s.provider == nil {
		return nil, &SafeError{Status: http.StatusServiceUnavailable, Message: "Could not retrieve the OpenAI model catalog."}
	}
	models, err := s.provider.ListModels(ctx, strings.TrimSpace(*key))
	if err != nil {
		return nil, &SafeError{Status: http.StatusServiceUnavailable, Message: "Could not retrieve the OpenAI model catalog."}
	}
	return models, nil
}

// HasScope verifies that the target session or IM channel exists in M1 storage.
func (s *Service) HasScope(ctx context.Context, scopeKind, scopeID string) (bool, error) {
	if s.db == nil || strings.TrimSpace(scopeID) == "" {
		return false, nil
	}
	var dummy int
	var err error
	switch scopeKind {
	case ScopeSession:
		err = s.db.Reader().QueryRowContext(ctx, `SELECT 1 FROM sessions WHERE id = ?`, scopeID).Scan(&dummy)
	case ScopeIM:
		err = s.db.Reader().QueryRowContext(ctx, `
			SELECT 1 FROM im_conversations WHERE id = ?
			UNION ALL SELECT 1 FROM sessions WHERE id = ?
			UNION ALL SELECT 1 FROM pa_bots WHERE id = ? AND deleted_at IS NULL
			LIMIT 1
		`, scopeID, scopeID, scopeID).Scan(&dummy)
	default:
		return false, ErrInvalid
	}
	if errors.Is(err, sql.ErrNoRows) {
		if scopeKind == ScopeIM && s.imScopeChecker != nil && s.imScopeChecker(ctx, scopeID) {
			return true, nil
		}
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// GetState returns the translation state, cached read results, and current preferences for a scope.
func (s *Service) GetState(ctx context.Context, scopeKind, scopeID string) (ScopeState, error) {
	ok, err := s.HasScope(ctx, scopeKind, scopeID)
	if err != nil {
		return ScopeState{}, err
	}
	if !ok {
		return ScopeState{}, ErrNotFound
	}
	st, err := s.loadScopeState(ctx, scopeKind, scopeID)
	if err != nil {
		return ScopeState{}, err
	}
	prefs := s.loadPreferences(ctx)
	records, err := s.ListRecords(ctx, scopeKind, scopeID)
	if err != nil {
		return ScopeState{}, err
	}
	readResults := make([]TranslationRecord, 0, len(records))
	for _, r := range records {
		if r.Purpose == PurposeRead && r.SourceID != "" {
			readResults = append(readResults, r)
		}
	}
	return ScopeState{
		Enabled:        st.Enabled,
		Revision:       st.Revision,
		ConfigRevision: s.ConfigRevision(ctx),
		Results:        readResults,
		Preferences:    prefs,
		Automatic:      map[string]any{},
	}, nil
}

// SetEnabled enables or disables translation for a session or IM channel after validating configuration.
func (s *Service) SetEnabled(ctx context.Context, scopeKind, scopeID string, enabled bool) (persistedScopeState, error) {
	ok, err := s.HasScope(ctx, scopeKind, scopeID)
	if err != nil {
		return persistedScopeState{}, err
	}
	if !ok {
		return persistedScopeState{}, ErrNotFound
	}

	if enabled {
		prefs := s.loadPreferences(ctx)
		if !isTranslationConfigured(prefs) {
			return persistedScopeState{}, ErrNotConfigured
		}
		if prefs.AgentID == OpenAIAgentID {
			revBefore := s.ConfigRevision(ctx)
			configured, err := s.KeyConfigured(ctx)
			if err != nil {
				return persistedScopeState{}, err
			}
			if !configured {
				return persistedScopeState{}, ErrKeyNotConfigured
			}
			if revBefore != s.ConfigRevision(ctx) {
				return persistedScopeState{}, ErrConfigChanged
			}
			stillExists, err := s.HasScope(ctx, scopeKind, scopeID)
			if err != nil {
				return persistedScopeState{}, err
			}
			if !stillExists {
				return persistedScopeState{}, ErrNotFound
			}
		} else if s.localAgent == nil {
			// R2-08: NEVER silently fall through to OpenAI when a local agent is selected without a runtime!
			return persistedScopeState{}, ErrLocalAgentUnavail
		}
	} else {
		// Disabling cancels in-flight requests and bumps cancel generation so late completions cannot persist.
		s.cancelAllForScope(scopeKind, scopeID)
	}

	releaseWrite := writeguard.Lock(&s.writeMu)
	defer releaseWrite()
	cur, err := s.loadScopeState(ctx, scopeKind, scopeID)
	if err != nil {
		return persistedScopeState{}, err
	}
	cur.Enabled = enabled
	cur.Revision++
	raw, _ := json.Marshal(cur)
	err = s.db.Settings().SetRaw(ctx, scopeStateConfigKey(scopeKind, scopeID), string(raw))
	releaseWrite()
	if err != nil {
		return persistedScopeState{}, err
	}

	notifyID := scopeID
	if scopeKind == ScopeIM {
		notifyID = "im:" + scopeID
	}
	s.publishUpdate(notifyID, map[string]any{
		"type":       "translation:updated",
		"session_id": notifyID,
		"enabled":    enabled,
	})
	return cur, nil
}

func computeCacheKey(purpose, sourceID, targetLang, agentID, model, sourceText string, doc *ComposerDocument) string {
	var docJSON []byte
	if doc != nil {
		docJSON, _ = json.Marshal(doc)
	}
	h := sha256.Sum256([]byte(fmt.Sprintf("v%d\x00%s\x00%s\x00%s\x00%s\x00%s\x00%s\x00%s",
		PromptVersion, purpose, sourceID, targetLang, agentID, model, sourceText, string(docJSON))))
	return hex.EncodeToString(h[:])
}

// Translate executes or returns a content+sourceId+config cached translation with singleflight
// coalescing, per-job isolated cancellation, bounded concurrency, and generation-checked
// publication (P1-05, P1-06, R2-06, R2-07, R2-08).
func (s *Service) Translate(ctx context.Context, req TranslateRequest) (TranslationRecord, error) {
	if err := validateTranslateRequest(req); err != nil {
		return TranslationRecord{}, err
	}
	if req.Document != nil {
		normDoc, err := NormalizeComposerDocument(req.Document)
		if err != nil {
			return TranslationRecord{}, err
		}
		// R2-06: Match packages/host/src/translation/service.ts:300-303 verbatim:
		// composerDocumentUserText(document).trim() MUST equal input.text.trim()!
		if strings.TrimSpace(ComposerDocumentUserText(normDoc)) != strings.TrimSpace(req.Text) {
			return TranslationRecord{}, &SafeError{Status: http.StatusBadRequest, Message: "Translation document does not match the message text."}
		}
		req.Document = normDoc
	}

	ok, err := s.HasScope(ctx, req.ScopeKind, req.ScopeID)
	if err != nil {
		return TranslationRecord{}, err
	}
	if !ok {
		return TranslationRecord{}, ErrNotFound
	}

	prefs := s.loadPreferences(ctx)
	if !isTranslationConfigured(prefs) {
		return TranslationRecord{}, ErrNotConfigured
	}
	targetLang := prefs.ReadingLanguage
	if req.Purpose == PurposeSend {
		targetLang = prefs.SendingLanguage
	}

	scopeKey := req.ScopeKind + "\x00" + req.ScopeID
	reqKey := scopeKey + "\x00" + req.RequestID

	// R2-07: Check & atomically reserve active requestId with a cancelable token STRICTLY BEFORE
	// cache lookup and broker key retrieval so:
	// 1. Reusing an active requestId ALWAYS returns 409 even when content hits the cache;
	// 2. Canceling a reserved request while TranslationKeyGet blocks aborts immediately and
	//    NEVER creates a job, invokes the provider, or persists a translation row!
	s.mu.Lock()
	if _, dup := s.reservations[reqKey]; dup {
		s.mu.Unlock()
		return TranslationRecord{}, &SafeError{Status: http.StatusConflict, Message: "Translation request is already running."}
	}
	res := &reqReservation{cancelCh: make(chan struct{})}
	s.reservations[reqKey] = res
	s.mu.Unlock()
	boundToJob := false
	defer func() {
		if !boundToJob {
			s.mu.Lock()
			if s.reservations[reqKey] == res {
				delete(s.reservations, reqKey)
			}
			s.mu.Unlock()
		}
	}()

	// R2-07: Include sourceId in cache key so identical text for distinct messages never collides!
	cacheKey := computeCacheKey(req.Purpose, req.SourceID, targetLang, prefs.AgentID, prefs.Model, req.Text, req.Document)
	if existing, found, err := s.getRecordByCacheKey(ctx, req.ScopeKind, req.ScopeID, cacheKey); err != nil {
		return TranslationRecord{}, err
	} else if found {
		s.mu.Lock()
		canceled := res.canceled || s.reservations[reqKey] != res
		s.mu.Unlock()
		if canceled || ctx.Err() != nil {
			return TranslationRecord{}, ErrRequestCanceled
		}
		return existing, nil
	}

	var apiKey string
	if prefs.AgentID == OpenAIAgentID {
		if s.keys == nil || !s.keys.Available() {
			return TranslationRecord{}, ErrKeyStoreUnavail
		}
		brokerCtx, cancelBroker := context.WithCancel(ctx)
		brokerDone := make(chan struct{})
		go func() {
			select {
			case <-res.cancelCh:
				cancelBroker()
			case <-brokerDone:
			}
		}()
		k, err := s.keys.TranslationKeyGet(brokerCtx)
		close(brokerDone)
		cancelBroker()

		// R2-07: Re-check reservation cancellation/ownership IMMEDIATELY after broker returns
		// (even if the broker ignored context cancellation).
		s.mu.Lock()
		canceled := res.canceled || s.reservations[reqKey] != res
		s.mu.Unlock()
		if canceled || ctx.Err() != nil {
			return TranslationRecord{}, ErrRequestCanceled
		}
		if err != nil {
			return TranslationRecord{}, ErrKeyStoreUnavail
		}
		if k == nil || strings.TrimSpace(*k) == "" {
			return TranslationRecord{}, ErrKeyNotConfigured
		}
		apiKey = strings.TrimSpace(*k)
	} else if s.localAgent == nil {
		// R2-08: NEVER fall through to OpenAI when local agent translation runtime is unavailable!
		return TranslationRecord{}, ErrLocalAgentUnavail
	}

	jobKey := scopeKey + "\x00" + cacheKey

	s.mu.Lock()
	// R2-07: Re-verify reservation ownership & non-canceled state under s.mu BEFORE joining
	// an existing job or spawning a new provider job!
	if res.canceled || s.reservations[reqKey] != res || ctx.Err() != nil {
		s.mu.Unlock()
		return TranslationRecord{}, ErrRequestCanceled
	}
	sub := &jobSubscriber{cancelCh: make(chan struct{})}

	if existingJob, running := s.jobs[jobKey]; running {
		existingJob.users[reqKey] = sub
		res.jobKey = jobKey
		boundToJob = true
		s.mu.Unlock()

		defer func() {
			s.mu.Lock()
			if cur, ok := existingJob.users[reqKey]; ok && cur == sub {
				delete(existingJob.users, reqKey)
				if s.reservations[reqKey] == res {
					delete(s.reservations, reqKey)
				}
			}
			s.mu.Unlock()
		}()

		select {
		case <-sub.cancelCh:
			return TranslationRecord{}, ErrRequestCanceled
		case <-ctx.Done():
			s.cancelSubscriber(reqKey, sub)
			return TranslationRecord{}, ErrRequestCanceled
		case <-existingJob.done:
			s.mu.Lock()
			wasCanceled := sub.canceled
			s.mu.Unlock()
			if wasCanceled {
				return TranslationRecord{}, ErrRequestCanceled
			}
			return existingJob.rec, existingJob.err
		}
	}

	// Bounded queue admission before spawning upstream work (P1-06).
	select {
	case s.queueSem <- struct{}{}:
	default:
		s.mu.Unlock()
		return TranslationRecord{}, ErrQueueFull
	}

	jobCtx, cancel := context.WithCancel(context.Background())
	job := &inflightJob{
		cacheKey:  cacheKey,
		scopeKey:  scopeKey,
		cancelGen: s.scopeCancels[scopeKey],
		done:      make(chan struct{}),
		cancel:    cancel,
		users:     map[string]*jobSubscriber{reqKey: sub},
	}
	s.jobs[jobKey] = job
	res.jobKey = jobKey
	boundToJob = true
	s.mu.Unlock()

	go s.runTranslationJob(jobCtx, jobKey, job, req, prefs, targetLang, apiKey)

	defer func() {
		s.mu.Lock()
		if cur, ok := job.users[reqKey]; ok && cur == sub {
			delete(job.users, reqKey)
			if s.reservations[reqKey] == res {
				delete(s.reservations, reqKey)
			}
		}
		s.mu.Unlock()
	}()

	select {
	case <-sub.cancelCh:
		return TranslationRecord{}, ErrRequestCanceled
	case <-ctx.Done():
		s.cancelSubscriber(reqKey, sub)
		return TranslationRecord{}, ErrRequestCanceled
	case <-job.done:
		s.mu.Lock()
		wasCanceled := sub.canceled
		s.mu.Unlock()
		if wasCanceled {
			return TranslationRecord{}, ErrRequestCanceled
		}
		return job.rec, job.err
	}
}

func (s *Service) runTranslationJob(
	jobCtx context.Context,
	jobKey string,
	job *inflightJob,
	req TranslateRequest,
	prefs storage.TranslationPreferences,
	targetLang string,
	apiKey string,
) {
	defer func() {
		<-s.queueSem
		s.mu.Lock()
		if s.jobs[jobKey] == job {
			delete(s.jobs, jobKey)
		}
		for u := range job.users {
			if r, ok := s.reservations[u]; ok && r.jobKey == jobKey {
				delete(s.reservations, u)
			}
		}
		s.mu.Unlock()
		job.cancel()
		close(job.done)
	}()

	// Acquire active concurrency slot (respecting cancellation while queued).
	select {
	case s.activeSem <- struct{}{}:
		defer func() { <-s.activeSem }()
	case <-jobCtx.Done():
		job.err = ErrRequestCanceled
		return
	}

	sources, textIndices := extractTranslatableSources(req.Text, req.Document)
	provReq := ProviderRequest{
		APIKey:         apiKey,
		AgentID:        prefs.AgentID,
		Model:          prefs.Model,
		Sources:        sources,
		TargetLanguage: targetLang,
		Purpose:        req.Purpose,
	}

	var translated []string
	var err error
	if prefs.AgentID == OpenAIAgentID {
		if s.provider == nil {
			err = ErrProviderUnavail
		} else {
			translated, err = s.provider.Translate(jobCtx, provReq)
		}
	} else {
		if s.localAgent != nil {
			translated, err = s.localAgent.TranslateWithAgent(jobCtx, provReq)
		} else {
			// R2-08: NEVER fall through to OpenAI provider for non-OpenAI agents!
			err = ErrLocalAgentUnavail
		}
	}

	if err != nil {
		if errors.Is(jobCtx.Err(), context.Canceled) {
			job.err = ErrRequestCanceled
			return
		}
		job.err = err
		return
	}

	outText, translatedDoc := applyTranslatedSources(req.Text, req.Document, textIndices, translated)

	// P1-06 & R2-07: Per-job AND scope-level generation-checked publication!
	// Cancelling another job in the same scope does NOT abort this job; cancelling THIS job
	// or disabling the whole scope prevents delayed persistence cleanly.
	s.mu.Lock()
	canceled := job.canceled ||
		errors.Is(jobCtx.Err(), context.Canceled) ||
		len(job.users) == 0 ||
		s.scopeCancels[job.scopeKey] != job.cancelGen ||
		s.jobs[jobKey] != job
	if canceled {
		s.mu.Unlock()
		job.err = ErrRequestCanceled
		return
	}

	rec := TranslationRecord{
		ID:                 uuid.NewString(),
		SessionID:          req.ScopeID,
		SourceText:         req.Text,
		Text:               outText,
		TargetLanguage:     targetLang,
		AgentID:            prefs.AgentID,
		Model:              prefs.Model,
		Purpose:            req.Purpose,
		SourceID:           req.SourceID,
		SourceDocument:     req.Document,
		TranslatedDocument: translatedDoc,
	}

	stored, persistErr := s.insertOrGetRecord(context.Background(), req.ScopeKind, req.ScopeID, job.cacheKey, rec)
	s.mu.Unlock()

	if persistErr != nil {
		job.err = persistErr
		return
	}
	job.rec = stored

	notifyID := req.ScopeID
	if req.ScopeKind == ScopeIM {
		notifyID = "im:" + req.ScopeID
	}
	s.publishUpdate(notifyID, map[string]any{
		"type":       "translation:updated",
		"session_id": notifyID,
		"result":     stored,
	})
}

func extractTranslatableSources(text string, doc *ComposerDocument) ([]string, []int) {
	if doc == nil || len(doc.Segments) == 0 {
		return []string{text}, nil
	}
	var sources []string
	var indices []int
	for i, seg := range doc.Segments {
		if seg.Type == "text" && seg.Text != nil && *seg.Text != "" {
			sources = append(sources, *seg.Text)
			indices = append(indices, i)
		}
	}
	if len(sources) == 0 {
		return []string{text}, nil
	}
	return sources, indices
}

func applyTranslatedSources(origText string, doc *ComposerDocument, indices []int, translated []string) (string, *ComposerDocument) {
	if doc == nil {
		if len(translated) > 0 {
			return translated[0], nil
		}
		return origText, nil
	}
	outDoc := &ComposerDocument{
		Version:  1,
		Segments: make([]ComposerSegment, len(doc.Segments)),
	}
	copy(outDoc.Segments, doc.Segments)
	for i, segIdx := range indices {
		if i < len(translated) {
			tVal := translated[i]
			outDoc.Segments[segIdx].Text = &tVal
		}
	}
	// R2-06: Match packages/host/src/translation/service.ts:412 verbatim:
	// text = composerDocumentUserText(translatedDocument) (NEVER injecting reference labels!).
	outText := ComposerDocumentUserText(outDoc)
	return outText, outDoc
}

func (s *Service) cancelSubscriber(reqKey string, targetSub *jobSubscriber) {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, ok := s.reservations[reqKey]
	if !ok {
		return
	}
	if res.jobKey == "" {
		if targetSub != nil {
			return
		}
		if !res.canceled {
			res.canceled = true
			close(res.cancelCh)
		}
		delete(s.reservations, reqKey)
		return
	}
	job, exists := s.jobs[res.jobKey]
	if !exists {
		if targetSub != nil {
			return
		}
		if !res.canceled {
			res.canceled = true
			close(res.cancelCh)
		}
		delete(s.reservations, reqKey)
		return
	}
	sub, hasSub := job.users[reqKey]
	if !hasSub {
		if targetSub != nil {
			return
		}
		if !res.canceled {
			res.canceled = true
			close(res.cancelCh)
		}
		delete(s.reservations, reqKey)
		return
	}
	if targetSub != nil && sub != targetSub {
		return
	}
	if !res.canceled {
		res.canceled = true
		close(res.cancelCh)
	}
	delete(s.reservations, reqKey)
	delete(job.users, reqKey)
	if !sub.canceled {
		sub.canceled = true
		close(sub.cancelCh)
	}
	if len(job.users) == 0 {
		// R2-07: Isolate cancellation strictly to THIS job (never bleed into sibling jobs in the scope!).
		job.canceled = true
		delete(s.jobs, res.jobKey)
		job.cancel()
	}
}

func (s *Service) cancelAllForScope(scopeKind, scopeID string) {
	scopeKey := scopeKind + "\x00" + scopeID
	prefix := scopeKey + "\x00"
	s.mu.Lock()
	defer s.mu.Unlock()
	s.scopeCancels[scopeKey]++
	// R2-07: Also cancel any unbound in-flight reservations in this scope (e.g. blocked in TranslationKeyGet).
	for reqKey, res := range s.reservations {
		if strings.HasPrefix(reqKey, prefix) {
			if !res.canceled {
				res.canceled = true
				close(res.cancelCh)
			}
			delete(s.reservations, reqKey)
		}
	}
	for k, job := range s.jobs {
		if job.scopeKey == scopeKey {
			job.canceled = true
			delete(s.jobs, k)
			for reqKey, sub := range job.users {
				if r, ok := s.reservations[reqKey]; ok && r.jobKey == k {
					if !r.canceled {
						r.canceled = true
						close(r.cancelCh)
					}
					delete(s.reservations, reqKey)
				}
				if sub != nil && !sub.canceled {
					sub.canceled = true
					close(sub.cancelCh)
				}
			}
			job.users = map[string]*jobSubscriber{}
			job.cancel()
		}
	}
}

// Cancel unsubscribes requestID from its in-flight job with true per-subscriber cancellation
// (cancelling A unblocks ONLY A with ErrRequestCanceled while subscriber B continues to completion!),
// aborting the underlying job and blocking delayed persistence only when zero subscribers remain (P1-06, R2-07).
func (s *Service) Cancel(ctx context.Context, scopeKind, scopeID, requestID string) error {
	scopeKey := scopeKind + "\x00" + scopeID
	reqKey := scopeKey + "\x00" + requestID
	s.cancelSubscriber(reqKey, nil)
	return nil
}

type persistedTranslationDocs struct {
	SourceDocument     *ComposerDocument `json:"sourceDocument,omitempty"`
	TranslatedDocument *ComposerDocument `json:"translatedDocument,omitempty"`
}

func (s *Service) hydrateRecordDocs(ctx context.Context, r *TranslationRecord) {
	if s.db == nil || r == nil || r.ID == "" {
		return
	}
	for _, key := range []string{translationDocKeyPrefix + r.ID, legacyTransMetaPrefix + r.ID} {
		raw, ok, err := s.db.Settings().GetRaw(ctx, key)
		if err != nil || !ok || strings.TrimSpace(raw) == "" {
			continue
		}
		var docs persistedTranslationDocs
		if err := json.Unmarshal([]byte(raw), &docs); err == nil {
			if docs.SourceDocument != nil {
				r.SourceDocument = docs.SourceDocument
			}
			if docs.TranslatedDocument != nil {
				r.TranslatedDocument = docs.TranslatedDocument
			}
			return
		}
	}
}

// ListRecords lists all cached translations for a scope ordered by creation time,
// hydrating persisted and imported ComposerDocument payloads (R2-06).
func (s *Service) ListRecords(ctx context.Context, scopeKind, scopeID string) ([]TranslationRecord, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, scope_id, purpose, COALESCE(source_id, ''),
		       source_text, translated_text, target_language, agent_id, model
		FROM translations
		WHERE scope_kind = ? AND scope_id = ?
		ORDER BY created_at ASC, id ASC
	`, scopeKind, scopeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []TranslationRecord{}
	for rows.Next() {
		var r TranslationRecord
		if err := rows.Scan(
			&r.ID, &r.SessionID, &r.Purpose, &r.SourceID,
			&r.SourceText, &r.Text, &r.TargetLanguage, &r.AgentID, &r.Model,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		s.hydrateRecordDocs(ctx, &out[i])
	}
	return out, nil
}

func (s *Service) getRecordByCacheKey(ctx context.Context, scopeKind, scopeID, cacheKey string) (TranslationRecord, bool, error) {
	var r TranslationRecord
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT id, scope_id, purpose, COALESCE(source_id, ''),
		       source_text, translated_text, target_language, agent_id, model
		FROM translations
		WHERE scope_kind = ? AND scope_id = ? AND request_id = ?
	`, scopeKind, scopeID, cacheKey).Scan(
		&r.ID, &r.SessionID, &r.Purpose, &r.SourceID,
		&r.SourceText, &r.Text, &r.TargetLanguage, &r.AgentID, &r.Model,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TranslationRecord{}, false, nil
	}
	if err != nil {
		return TranslationRecord{}, false, err
	}
	s.hydrateRecordDocs(ctx, &r)
	return r, true, nil
}

// insertOrGetRecord persists the translation result AND its ComposerDocument metadata
// inside a SINGLE atomic SQLite transaction so a document-write failure never leaves behind
// a cached documentless translation row (R2-06).
func (s *Service) insertOrGetRecord(ctx context.Context, scopeKind, scopeID, cacheKey string, rec TranslationRecord) (TranslationRecord, error) {
	releaseWrite := writeguard.Lock(&s.writeMu)
	defer releaseWrite()
	var sourceID any
	if rec.SourceID != "" {
		sourceID = rec.SourceID
	}

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return TranslationRecord{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO translations (
			id, scope_kind, scope_id, request_id, purpose, source_id,
			source_text, translated_text, target_language, agent_id, model
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.ID, scopeKind, scopeID, cacheKey, rec.Purpose, sourceID,
		rec.SourceText, rec.Text, rec.TargetLanguage, rec.AgentID, rec.Model)
	if err == nil && (rec.SourceDocument != nil || rec.TranslatedDocument != nil) {
		if n, _ := res.RowsAffected(); n > 0 {
			raw, mErr := json.Marshal(persistedTranslationDocs{
				SourceDocument:     rec.SourceDocument,
				TranslatedDocument: rec.TranslatedDocument,
			})
			if mErr != nil {
				err = mErr
			} else {
				_, err = tx.ExecContext(ctx, `
					INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
					ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
				`, translationDocKeyPrefix+rec.ID, string(raw))
			}
		}
	}
	if err == nil {
		if err = tx.Commit(); err == nil {
			committed = true
		}
	}
	releaseWrite()
	if err != nil {
		return TranslationRecord{}, err
	}
	stored, found, err := s.getRecordByCacheKey(ctx, scopeKind, scopeID, cacheKey)
	if err != nil {
		return TranslationRecord{}, err
	}
	if !found {
		return rec, nil
	}
	return stored, nil
}

func (s *Service) loadScopeState(ctx context.Context, scopeKind, scopeID string) (persistedScopeState, error) {
	raw, ok, err := s.db.Settings().GetRaw(ctx, scopeStateConfigKey(scopeKind, scopeID))
	if err != nil || !ok {
		return persistedScopeState{}, err
	}
	var st persistedScopeState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		return persistedScopeState{}, nil
	}
	return st, nil
}

func (s *Service) loadPreferences(ctx context.Context) storage.TranslationPreferences {
	if s.db != nil {
		if cfg, err := s.db.Settings().Load(ctx); err == nil {
			return cfg.Translation
		}
	}
	return storage.DefaultSystemConfig("", 0).Translation
}

func (s *Service) publishUpdate(notifyID string, payload map[string]any) {
	if s.bus != nil {
		s.bus.Publish(bus.Event{
			Topic:     "translation:updated",
			SessionID: notifyID,
			Payload:   payload,
		})
	}
	if s.wsHub != nil {
		s.wsHub.Broadcast(ws.OutboundMessage{
			Type:    "translation:updated",
			Payload: payload,
		})
	}
}

func validateTranslateRequest(req TranslateRequest) error {
	if req.ScopeKind != ScopeSession && req.ScopeKind != ScopeIM {
		return ErrInvalid
	}
	if strings.TrimSpace(req.ScopeID) == "" {
		return ErrInvalid
	}
	if strings.TrimSpace(req.RequestID) == "" || len(req.RequestID) > MaxRequestIDLen {
		return ErrInvalid
	}
	if req.Purpose != PurposeSend && req.Purpose != PurposeRead {
		return ErrInvalid
	}
	if len(req.SourceID) > MaxSourceIDLen {
		return ErrInvalid
	}
	rc := utf8.RuneCountInString(req.Text)
	if rc == 0 || rc > MaxTextChars {
		return ErrInvalid
	}
	return nil
}

func isTranslationConfigured(p storage.TranslationPreferences) bool {
	return strings.TrimSpace(p.AgentID) != "" &&
		!strings.HasPrefix(p.AgentID, "remote:") &&
		strings.TrimSpace(p.Model) != "" &&
		strings.TrimSpace(p.SendingLanguage) != "" &&
		strings.TrimSpace(p.ReadingLanguage) != ""
}

func scopeStateConfigKey(scopeKind, scopeID string) string {
	return "translation_state:" + scopeKind + ":" + scopeID
}
