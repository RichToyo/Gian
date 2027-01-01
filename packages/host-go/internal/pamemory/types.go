package pamemory

import (
	"errors"
	"fmt"
	"strings"
)

// Domain sentinel errors returned by the PA memory claims store.
var (
	ErrInvalidArgument  = errors.New("pamemory: invalid argument")
	ErrNotFound         = errors.New("pamemory: not found")
	ErrConflict         = errors.New("pamemory: conflict")
	ErrPermissionDenied = errors.New("pamemory: permission denied")
)

// ClaimKind enumerates structured PA memory claim types.
type ClaimKind string

const (
	KindFact       ClaimKind = "fact"
	KindPreference ClaimKind = "preference"
	KindRule       ClaimKind = "rule"
	KindDecision   ClaimKind = "decision"
	KindStatus     ClaimKind = "status"
	KindCorrection ClaimKind = "correction"
)

// ClaimStatus enumerates the lifecycle state of a PA memory claim.
type ClaimStatus string

const (
	StatusActive     ClaimStatus = "active"
	StatusSuperseded ClaimStatus = "superseded"
	StatusForgotten  ClaimStatus = "forgotten"
)

const (
	DefaultScope     = "global"
	DefaultLimit     = 20
	MaxLimit         = 100
	MaxSubjectRunes  = 256
	MaxScopeRunes    = 256
	MaxContentRunes  = 8192
	MaxQueryRunes    = 512
	MaxMetadataRunes = 1024

	// Non-sensitive tombstone placeholders written when a claim chain is
	// permanently forgotten and scrubbed.
	ForgottenSubjectPlaceholder = "Forgotten"
	ForgottenContentPlaceholder = "[Forgotten]"
)

// AllKinds returns all valid claim kinds in canonical order.
func AllKinds() []ClaimKind {
	return []ClaimKind{
		KindFact,
		KindPreference,
		KindRule,
		KindDecision,
		KindStatus,
		KindCorrection,
	}
}

// ValidateKind checks whether kind is a supported ClaimKind.
func ValidateKind(kind ClaimKind) error {
	switch kind {
	case KindFact, KindPreference, KindRule, KindDecision, KindStatus, KindCorrection:
		return nil
	default:
		return fmt.Errorf("%w: kind must be one of fact, preference, rule, decision, status, correction", ErrInvalidArgument)
	}
}

// ValidateStatus checks whether status is a supported ClaimStatus.
func ValidateStatus(status ClaimStatus) error {
	switch status {
	case StatusActive, StatusSuperseded, StatusForgotten:
		return nil
	default:
		return fmt.Errorf("%w: status must be one of active, superseded, forgotten", ErrInvalidArgument)
	}
}

// Claim represents a single structured PA memory claim persisted in SQLite.
type Claim struct {
	ID                string      `json:"id"`
	BotID             string      `json:"bot_id"`
	Subject           string      `json:"subject"`
	Scope             string      `json:"scope"`
	Kind              ClaimKind   `json:"kind"`
	Content           string      `json:"content"`
	Status            ClaimStatus `json:"status"`
	EffectiveAt       string      `json:"effective_at"`
	KnownAt           string      `json:"known_at"`
	SupersedesClaimID string      `json:"supersedes_claim_id,omitempty"`
	SourceMsgID       string      `json:"source_msg_id,omitempty"`
	SourceSessionID   string      `json:"source_session_id,omitempty"`
	SourcePath        string      `json:"source_path,omitempty"`
	Confidence        float64     `json:"confidence"`
	CreatedAt         string      `json:"created_at"`
	UpdatedAt         string      `json:"updated_at"`
	ForgottenAt       string      `json:"forgotten_at,omitempty"`
}

// RecordClaimInput specifies fields for recording or superseding a claim.
type RecordClaimInput struct {
	BotID             string    `json:"bot_id,omitempty"`
	Subject           string    `json:"subject"`
	Scope             string    `json:"scope,omitempty"`
	Kind              ClaimKind `json:"kind"`
	Content           string    `json:"content"`
	EffectiveAt       string    `json:"effective_at,omitempty"`
	KnownAt           string    `json:"known_at,omitempty"`
	SupersedesClaimID string    `json:"supersedes_claim_id,omitempty"`
	SourceMsgID       string    `json:"source_msg_id,omitempty"`
	SourceSessionID   string    `json:"source_session_id,omitempty"`
	SourcePath        string    `json:"source_path,omitempty"`
	Confidence        *float64  `json:"confidence,omitempty"`
}

// RecordClaimResult is returned after recording a claim.
type RecordClaimResult struct {
	Claim             Claim  `json:"claim"`
	SupersededClaimID string `json:"superseded_claim_id,omitempty"`
}

// SearchClaimsInput specifies query and filter criteria for searching claims.
type SearchClaimsInput struct {
	BotID          string      `json:"bot_id,omitempty"`
	Query          string      `json:"query,omitempty"`
	Scope          string      `json:"scope,omitempty"`
	Kind           ClaimKind   `json:"kind,omitempty"`
	Subject        string      `json:"subject,omitempty"`
	Status         ClaimStatus `json:"status,omitempty"`
	Limit          int         `json:"limit,omitempty"`
	IncludeHistory bool        `json:"include_history,omitempty"`
	Cursor         string      `json:"cursor,omitempty"`
}

// SearchClaimsResult contains ranked or chronologically ordered claims.
type SearchClaimsResult struct {
	Claims     []Claim `json:"claims"`
	Total      int     `json:"total"`
	NextCursor string  `json:"next_cursor,omitempty"`
}

// ForgetClaimInput specifies the target claim ID or (subject, scope) pair to forget.
type ForgetClaimInput struct {
	BotID   string `json:"bot_id,omitempty"`
	ClaimID string `json:"claim_id,omitempty"`
	Subject string `json:"subject,omitempty"`
	Scope   string `json:"scope,omitempty"`
}

// AffectedClaimRefs lists deduplicated source references touched by a forget operation.
type AffectedClaimRefs struct {
	SourcePaths      []string `json:"source_paths"`
	SourceMsgIDs     []string `json:"source_msg_ids"`
	SourceSessionIDs []string `json:"source_session_ids"`
}

// ForgetClaimResult summarizes a full-chain active forgetting operation.
type ForgetClaimResult struct {
	ForgottenClaimIDs []string          `json:"forgotten_claim_ids"`
	ForgottenCount    int               `json:"forgotten_count"`
	AffectedRefs      AffectedClaimRefs `json:"affected_refs"`
}

func normalizeTrimmed(s string) string {
	return strings.TrimSpace(s)
}
