package session

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

//go:embed assets/logos/*.png
var embeddedProxyLogos embed.FS

var proxyLogoFileBase = map[string]string{
	"claude":              "claude",
	"codex":               "codex",
	"io.gian.antigravity": "antigravity",
	"kimi":                "kimi",
	"grok":                "grok",
	"ai.deepseek.harness": "dsh",
	"com.zhipu.zcode":     "zcode",
	"io.minimax.code":     "minimax",
	"works.earendil.pi":   "pi",
}

func (m *Manager) serveProxyLogo(w http.ResponseWriter, r *http.Request, rawPluginID, variant string) {
	canonID := proxy.CanonicalProviderID(rawPluginID)
	v := strings.ToLower(strings.TrimSpace(variant))
	if v == "" {
		v = "light"
	}
	if v != "light" && v != "dark" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "logo not found"})
		return
	}
	base, ok := proxyLogoFileBase[canonID]
	if !ok && m.db != nil {
		// Defensive fallback: if a caller passes an agent UUID, resolve its pluginId.
		if ag, err := m.db.Agents().Get(r.Context(), strings.TrimSpace(rawPluginID)); err == nil {
			canonID = proxy.CanonicalProviderID(ag.PluginID)
			base, ok = proxyLogoFileBase[canonID]
		}
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "logo not found"})
		return
	}
	data, err := embeddedProxyLogos.ReadFile(fmt.Sprintf("assets/logos/%s-%s.png", base, v))
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "logo not found"})
		return
	}
	sum := sha256.Sum256(data)
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (m *Manager) handleGetProxyLogoQuery(w http.ResponseWriter, r *http.Request) {
	m.serveProxyLogo(w, r, r.PathValue("pluginId"), r.URL.Query().Get("variant"))
}

func (m *Manager) handleGetProxyLogoVariant(w http.ResponseWriter, r *http.Request) {
	m.serveProxyLogo(w, r, r.PathValue("pluginId"), r.PathValue("variant"))
}

func (m *Manager) handleGetProxyDoc(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "documentation not found"})
}

func (m *Manager) handleListApps(w http.ResponseWriter, r *http.Request) {
	if runtime.GOOS != "darwin" {
		writeJSON(w, http.StatusOK, map[string]any{"apps": []string{}})
		return
	}
	dirs := []string{
		"/Applications",
		"/Applications/Utilities",
		"/System/Applications",
		"/System/Applications/Utilities",
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	seen := make(map[string]struct{})
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			if strings.HasSuffix(name, ".app") && !strings.HasPrefix(name, ".") {
				seen[strings.TrimSuffix(name, ".app")] = struct{}{}
			}
		}
	}
	apps := make([]string, 0, len(seen))
	for name := range seen {
		apps = append(apps, name)
	}
	sort.Slice(apps, func(i, j int) bool {
		li, lj := strings.ToLower(apps[i]), strings.ToLower(apps[j])
		if li != lj {
			return li < lj
		}
		return apps[i] < apps[j]
	})
	writeJSON(w, http.StatusOK, map[string]any{"apps": apps})
}

func (m *Manager) handleGetAppIcon(w http.ResponseWriter, r *http.Request) {
	if runtime.GOOS != "darwin" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" || strings.ContainsAny(name, "/\\\x00") || strings.Contains(name, "..") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid app name"})
		return
	}
	pngBytes, ok := m.loadOrRenderMacAppIcon(r.Context(), name)
	if !ok || len(pngBytes) == 0 {
		w.Header().Set("Cache-Control", "public, max-age=300")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pngBytes)
}

func (m *Manager) loadOrRenderMacAppIcon(ctx context.Context, appName string) ([]byte, bool) {
	var cachePath string
	if m.dataDir != "" {
		cacheDir := filepath.Join(m.dataDir, "app-icons")
		_ = os.MkdirAll(cacheDir, 0o700)
		sum := sha256.Sum256([]byte(appName))
		safeKey := hex.EncodeToString(sum[:])[:24]
		cachePath = filepath.Join(cacheDir, safeKey+".png")
		if data, err := os.ReadFile(cachePath); err == nil && len(data) > 0 {
			return data, true
		}
	}

	appBundle := findMacAppBundle(appName)
	if appBundle == "" {
		return nil, false
	}
	icnsPath := findMacAppIcns(ctx, appBundle)
	if icnsPath == "" {
		return nil, false
	}

	tmpDir, err := os.MkdirTemp("", "gian-app-icon-*")
	if err != nil {
		return nil, false
	}
	defer os.RemoveAll(tmpDir)
	outPNG := filepath.Join(tmpDir, "icon.png")

	convCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(convCtx, "/usr/bin/sips", "-s", "format", "png", "-z", "64", "64", icnsPath, "--out", outPNG)
	if err := cmd.Run(); err != nil {
		return nil, false
	}
	pngBytes, err := os.ReadFile(outPNG)
	if err != nil || len(pngBytes) == 0 {
		return nil, false
	}
	if cachePath != "" {
		_ = os.WriteFile(cachePath, pngBytes, 0o600)
	}
	return pngBytes, true
}

func findMacAppBundle(appName string) string {
	dirs := []string{
		"/Applications",
		"/Applications/Utilities",
		"/System/Applications",
		"/System/Applications/Utilities",
		"/System/Library/CoreServices",
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	target := appName
	if !strings.HasSuffix(target, ".app") {
		target += ".app"
	}
	for _, dir := range dirs {
		cand := filepath.Join(dir, target)
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return ""
}

func findMacAppIcns(ctx context.Context, appBundle string) string {
	resDir := filepath.Join(appBundle, "Contents", "Resources")
	plistPath := filepath.Join(appBundle, "Contents", "Info.plist")
	readCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	for _, key := range []string{"CFBundleIconFile", "CFBundleIconName"} {
		out, err := exec.CommandContext(readCtx, "/usr/bin/defaults", "read", plistPath, key).Output()
		if err != nil {
			continue
		}
		iconName := strings.TrimSpace(string(out))
		if iconName == "" {
			continue
		}
		candidates := []string{filepath.Join(resDir, iconName)}
		if !strings.HasSuffix(strings.ToLower(iconName), ".icns") {
			candidates = append(candidates, filepath.Join(resDir, iconName+".icns"))
		}
		for _, c := range candidates {
			if info, err := os.Stat(c); err == nil && !info.IsDir() {
				return c
			}
		}
	}
	entries, err := os.ReadDir(resDir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".icns") {
			return filepath.Join(resDir, e.Name())
		}
	}
	return ""
}

func (m *Manager) handleRemoteWorkingTrees(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, []any{})
}
