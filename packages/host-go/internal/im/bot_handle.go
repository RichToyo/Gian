package im

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

const maxBotHandleLen = 32

// SanitizeBotHandle derives a deterministic, valid lowercase handle (at most 32 chars)
// from a bot's display name and localBotID. When the name has fewer than 2 ASCII slug
// characters or collapses to the bare literal "bot", it returns "bot-<shortID>".
func SanitizeBotHandle(name, localBotID string) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case r == '_':
			b.WriteByte('_')
			prevDash = false
		case !prevDash:
			b.WriteByte('-')
			prevDash = true
		}
	}
	h := strings.Trim(b.String(), "-_")
	if len(h) > maxBotHandleLen {
		h = strings.TrimRight(h[:maxBotHandleLen], "-_")
	}
	if len(h) < 2 || h == "bot" || ValidateHandle(h) != nil {
		h = appendBotHandleSuffix("bot", botHandleShortID(localBotID, 8))
	}
	if ValidateHandle(h) != nil {
		h = appendBotHandleSuffix("bot", botHandleHash(localBotID, 8))
	}
	return h
}

func botHandleShortID(localBotID string, n int) string {
	var b strings.Builder
	for _, r := range strings.ToLower(localBotID) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			if b.Len() >= n {
				break
			}
		}
	}
	if b.Len() == 0 {
		return botHandleHash(localBotID, n)
	}
	return b.String()
}

func botHandleHash(localBotID string, n int) string {
	sum := sha256.Sum256([]byte(localBotID))
	h := hex.EncodeToString(sum[:])
	if n > 0 && n < len(h) {
		return h[:n]
	}
	return h
}

func appendBotHandleSuffix(base, suffix string) string {
	base = strings.Trim(strings.ToLower(base), "._-")
	if base == "" {
		base = "bot"
	}
	suffix = strings.Trim(strings.ToLower(suffix), "._-")
	if suffix == "" {
		suffix = "1"
	}
	maxBase := maxBotHandleLen - 1 - len(suffix)
	if maxBase < 1 {
		if len(suffix) > maxBotHandleLen-2 {
			suffix = suffix[:maxBotHandleLen-2]
		}
		return "b-" + suffix
	}
	if len(base) > maxBase {
		base = strings.TrimRight(base[:maxBase], "._-")
		if base == "" {
			base = "b"
		}
	}
	return base + "-" + suffix
}

// nextUniqueBotHandle returns a deterministic valid handle not present in taken (lowercase keys).
func nextUniqueBotHandle(base, localBotID string, taken map[string]bool) string {
	base = strings.TrimSpace(strings.ToLower(base))
	if ValidateHandle(base) != nil || base == "bot" {
		base = "bot"
	}
	if base != "bot" && ValidateHandle(base) == nil && !taken[base] {
		return base
	}
	if len(base) > maxBotHandleLen {
		base = strings.TrimRight(base[:maxBotHandleLen], "._-")
		if base == "" {
			base = "bot"
		}
	}
	short4 := botHandleShortID(localBotID, 4)
	short8 := botHandleShortID(localBotID, 8)
	hash4 := botHandleHash(localBotID, 4)
	hash8 := botHandleHash(localBotID, 8)
	var candidates []string
	if base == "bot" {
		candidates = []string{
			appendBotHandleSuffix("bot", short8),
			appendBotHandleSuffix("bot", hash8),
		}
	} else {
		candidates = []string{
			appendBotHandleSuffix(base, short4),
			appendBotHandleSuffix(base, hash4),
			appendBotHandleSuffix(base, short8),
			appendBotHandleSuffix(base, hash8),
		}
	}
	for _, c := range candidates {
		if ValidateHandle(c) == nil && !taken[c] {
			return c
		}
	}
	for i := 2; i < 1000; i++ {
		c := appendBotHandleSuffix(base, fmt.Sprintf("%s-%d", short4, i))
		if ValidateHandle(c) == nil && !taken[c] {
			return c
		}
	}
	return appendBotHandleSuffix("bot", botHandleHash(fmt.Sprintf("%s-%d", localBotID, len(taken)), 12))
}
