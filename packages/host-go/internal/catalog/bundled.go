package catalog

import (
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// BundledProxyVersions maps each canonical provider plugin ID to the exact
// PluginVersion compiled into Gian's bundled Go proxy binaries.
var BundledProxyVersions = map[string]string{
	"claude":              "0.8.4",
	"codex":               "0.8.3",
	"works.earendil.pi":   "0.1.1",
	"io.gian.antigravity": "0.8.5",
	"kimi":                "0.8.3",
	"io.minimax.code":     "0.1.1",
	"grok":                "0.8.3",
	"ai.deepseek.harness": "0.8.3",
	"com.zhipu.zcode":     "0.8.3",
}

// BundledProxyVersion returns the canonical bundled Go proxy version for pluginID,
// or "" if pluginID is not one of the bundled Go proxies.
func BundledProxyVersion(pluginID string) string {
	canon := proxy.CanonicalProviderID(pluginID)
	return BundledProxyVersions[canon]
}

// IsLegacyJSEntry reports whether path points to a legacy Node.js proxy script (.mjs/.js/.cjs).
func IsLegacyJSEntry(path string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(path)))
	return ext == ".mjs" || ext == ".js" || ext == ".cjs"
}

// CompareSemver compares two strict SemVer 2.0 strings (ignoring +build metadata).
// Returns -1 if a < b, 0 if a == b, +1 if a > b, and ok=false if either input is not valid SemVer.
func CompareSemver(a, b string) (int, bool) {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if !semverPattern.MatchString(a) || !semverPattern.MatchString(b) {
		return 0, false
	}
	aMain, aPre := splitSemverPre(a)
	bMain, bPre := splitSemverPre(b)
	aCore, _, okA := parseSemverPart(aMain)
	bCore, _, okB := parseSemverPart(bMain)
	if !okA || !okB {
		return 0, false
	}
	if c := cmpSemver(aCore, bCore); c != 0 {
		return c, true
	}
	if aPre == "" && bPre == "" {
		return 0, true
	}
	if aPre == "" {
		return 1, true
	}
	if bPre == "" {
		return -1, true
	}
	aIDs := strings.Split(aPre, ".")
	bIDs := strings.Split(bPre, ".")
	n := len(aIDs)
	if len(bIDs) < n {
		n = len(bIDs)
	}
	for i := 0; i < n; i++ {
		if aIDs[i] == bIDs[i] {
			continue
		}
		ai, errA := strconv.Atoi(aIDs[i])
		bi, errB := strconv.Atoi(bIDs[i])
		switch {
		case errA == nil && errB == nil:
			if ai < bi {
				return -1, true
			}
			return 1, true
		case errA == nil && errB != nil:
			return -1, true
		case errA != nil && errB == nil:
			return 1, true
		default:
			if aIDs[i] < bIDs[i] {
				return -1, true
			}
			return 1, true
		}
	}
	if len(aIDs) < len(bIDs) {
		return -1, true
	}
	if len(aIDs) > len(bIDs) {
		return 1, true
	}
	return 0, true
}

func splitSemverPre(v string) (core string, pre string) {
	if idx := strings.IndexByte(v, '+'); idx >= 0 {
		v = v[:idx]
	}
	if idx := strings.IndexByte(v, '-'); idx >= 0 {
		return v[:idx], v[idx+1:]
	}
	return v, ""
}

// ShouldPreferBundledProxy guards 0.8+ bundled native Go proxies against stale
// 0.7 TS (.mjs/.js/.cjs) catalog installs or older catalog versions.
// Explicit user rollbacks to a native Go proxy are honored.
func ShouldPreferBundledProxy(active *PluginInstallState, bundledEntry, pluginID string) (bool, string) {
	if strings.TrimSpace(bundledEntry) == "" || IsLegacyJSEntry(bundledEntry) {
		return false, ""
	}
	if active == nil || strings.TrimSpace(active.EntryPath) == "" {
		return true, "no active catalog plugin"
	}
	bundledVer := BundledProxyVersion(pluginID)
	if IsLegacyJSEntry(active.EntryPath) {
		if bundledVer == "" {
			return true, fmt.Sprintf("legacy JS catalog plugin (%s) superseded by bundled native Go proxy", active.Version)
		}
		if cmp, ok := CompareSemver(bundledVer, active.Version); !ok || cmp >= 0 {
			return true, fmt.Sprintf("legacy JS catalog plugin (%s) superseded by bundled native Go proxy (%s)", active.Version, bundledVer)
		}
	}
	if !active.RolledBack && bundledVer != "" {
		if cmp, ok := CompareSemver(bundledVer, active.Version); ok && cmp > 0 {
			return true, fmt.Sprintf("catalog plugin (%s) is older than bundled Go proxy (%s)", active.Version, bundledVer)
		}
	}
	return false, ""
}
