package pamemory

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"strings"
)

const (
	claimCursorVersion    = 1
	claimCursorModeList   = "list"
	claimCursorModeSearch = "search"
	maxClaimCursorLen     = 2048
)

type claimCursor struct {
	Version     int    `json:"v"`
	Mode        string `json:"m"`
	FilterHash  string `json:"f"`
	Bucket      int    `json:"b,omitempty"`
	RankBits    uint64 `json:"r,omitempty"`
	HasRank     bool   `json:"hr,omitempty"`
	StatusRank  int    `json:"s,omitempty"`
	EffectiveAt string `json:"e"`
	CreatedAt   string `json:"c"`
	ID          string `json:"i"`
}

func claimStatusRank(status ClaimStatus) int {
	switch status {
	case StatusActive:
		return 0
	case StatusSuperseded:
		return 1
	default:
		return 2
	}
}

func claimFilterHash(botID, query, scope string, kind ClaimKind, subject string, status ClaimStatus, includeHistory bool) string {
	h := sha256.New()
	writePart := func(s string) {
		_, _ = fmt.Fprintf(h, "%d:%s|", len(s), s)
	}
	writePart(botID)
	writePart(query)
	writePart(scope)
	writePart(string(kind))
	writePart(subject)
	writePart(string(status))
	if includeHistory {
		writePart("1")
	} else {
		writePart("0")
	}
	sum := h.Sum(nil)
	return hex.EncodeToString(sum[:16])
}

func encodeClaimCursor(cur claimCursor) (string, error) {
	raw, err := json.Marshal(cur)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func decodeClaimCursor(raw, expectedMode, expectedFilterHash string) (*claimCursor, error) {
	if raw == "" {
		return nil, nil
	}
	if len(raw) > maxClaimCursorLen || strings.IndexByte(raw, 0) >= 0 {
		return nil, fmt.Errorf("%w: invalid cursor", ErrInvalidArgument)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed != raw {
		return nil, fmt.Errorf("%w: invalid cursor", ErrInvalidArgument)
	}
	payload, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || len(payload) == 0 {
		return nil, fmt.Errorf("%w: invalid cursor", ErrInvalidArgument)
	}

	var cur claimCursor
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cur); err != nil {
		return nil, fmt.Errorf("%w: invalid cursor", ErrInvalidArgument)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, fmt.Errorf("%w: invalid cursor", ErrInvalidArgument)
	}

	if cur.Version != claimCursorVersion {
		return nil, fmt.Errorf("%w: invalid cursor version", ErrInvalidArgument)
	}
	if cur.Mode != expectedMode {
		return nil, fmt.Errorf("%w: cursor mode does not match query", ErrInvalidArgument)
	}
	if cur.FilterHash != expectedFilterHash {
		return nil, fmt.Errorf("%w: cursor does not match active filters", ErrInvalidArgument)
	}
	if cur.EffectiveAt == "" || cur.CreatedAt == "" || cur.ID == "" {
		return nil, fmt.Errorf("%w: invalid cursor position", ErrInvalidArgument)
	}

	switch cur.Mode {
	case claimCursorModeList:
		if cur.Bucket != 0 || cur.HasRank || cur.RankBits != 0 {
			return nil, fmt.Errorf("%w: invalid list cursor", ErrInvalidArgument)
		}
		if cur.StatusRank < 0 || cur.StatusRank > 2 {
			return nil, fmt.Errorf("%w: invalid list cursor status", ErrInvalidArgument)
		}
	case claimCursorModeSearch:
		switch cur.Bucket {
		case 0:
			if !cur.HasRank || cur.StatusRank != 0 {
				return nil, fmt.Errorf("%w: invalid search cursor", ErrInvalidArgument)
			}
			rank := math.Float64frombits(cur.RankBits)
			if math.IsNaN(rank) || math.IsInf(rank, 0) {
				return nil, fmt.Errorf("%w: invalid search cursor rank", ErrInvalidArgument)
			}
		case 1:
			if cur.HasRank || cur.RankBits != 0 || (cur.StatusRank != 1 && cur.StatusRank != 2) {
				return nil, fmt.Errorf("%w: invalid historical search cursor", ErrInvalidArgument)
			}
		default:
			return nil, fmt.Errorf("%w: invalid search cursor bucket", ErrInvalidArgument)
		}
	default:
		return nil, fmt.Errorf("%w: invalid cursor mode", ErrInvalidArgument)
	}

	return &cur, nil
}

func isAfterHistoricalCursor(c Claim, cur *claimCursor) bool {
	if cur == nil {
		return true
	}
	sr := claimStatusRank(c.Status)
	if sr != cur.StatusRank {
		return sr > cur.StatusRank
	}
	if c.EffectiveAt != cur.EffectiveAt {
		return c.EffectiveAt < cur.EffectiveAt
	}
	if c.CreatedAt != cur.CreatedAt {
		return c.CreatedAt < cur.CreatedAt
	}
	return c.ID < cur.ID
}
