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
	// Prefer verified signed catalog branding asset when present so remote catalog plugins work seamlessly.
	if m.catalogMgr != nil {
		if idx := m.catalogMgr.CurrentIndex(); idx != nil {
			for _, p := range idx.Plugins {
				if p.PluginID == rawPluginID || proxy.CanonicalProviderID(p.PluginID) == canonID {
					var relPath, mediaType string
					if p.Branding != nil {
						if v == "dark" {
							relPath, mediaType = p.Branding.Dark.Path, p.Branding.Dark.MediaType
						} else {
							relPath, mediaType = p.Branding.Light.Path, p.Branding.Light.MediaType
						}
					} else if p.Logos != nil {
						relPath = p.Logos[v]
						mediaType = "image/png"
						if strings.HasSuffix(strings.ToLower(relPath), ".webp") {
							mediaType = "image/webp"
						}
					}
					if relPath != "" {
						if data, err := m.catalogMgr.ReadCatalogAsset(relPath); err == nil && len(data) > 0 {
							if mediaType == "" {
								mediaType = "image/png"
							}
							sum := sha256.Sum256(data)
							w.Header().Set("Content-Type", mediaType)
							w.Header().Set("Cache-Control", "private, max-age=300")
							w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
							w.Header().Set("X-Content-Type-Options", "nosniff")
							w.WriteHeader(http.StatusOK)
							_, _ = w.Write(data)
							return
						}
					}
					break
				}
			}
		}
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
	rawPluginID := r.PathValue("pluginId")
	canonID := proxy.CanonicalProviderID(rawPluginID)
	docKey := strings.ToLower(strings.TrimSpace(r.PathValue("document")))
	if m.catalogMgr != nil {
		if idx := m.catalogMgr.CurrentIndex(); idx != nil {
			for _, p := range idx.Plugins {
				if p.PluginID == rawPluginID || proxy.CanonicalProviderID(p.PluginID) == canonID {
					var relPath string
					if p.Documentation != nil {
						switch docKey {
						case "overview":
							relPath = p.Documentation.Overview.Path
						case "setup":
							relPath = p.Documentation.Setup.Path
						case "usage":
							relPath = p.Documentation.Usage.Path
						case "troubleshooting":
							relPath = p.Documentation.Troubleshooting.Path
						}
					} else if p.Docs != nil {
						relPath = p.Docs[docKey]
					}
					if relPath != "" {
						if data, err := m.catalogMgr.ReadCatalogAsset(relPath); err == nil && len(data) > 0 {
							w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
							w.Header().Set("Cache-Control", "private, max-age=300")
							w.Header().Set("X-Content-Type-Options", "nosniff")
							w.WriteHeader(http.StatusOK)
							_, _ = w.Write(data)
							return
						}
					}
					break
				}
			}
		}
	}
	var meta *bundledProxyMetadata
	for i := range canonicalBundledProxyCatalog {
		if proxy.CanonicalProviderID(canonicalBundledProxyCatalog[i].PluginID) == canonID {
			meta = &canonicalBundledProxyCatalog[i]
			break
		}
	}
	if meta == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "documentation not found"})
		return
	}
	var content string
	switch docKey {
	case "overview":
		content = fmt.Sprintf("# %s\n\n%s.\n\n- **Plugin ID**: `%s`\n- **Runtime**: %s\n- **Official Install**: %s\n",
			meta.DisplayName, meta.Tagline, meta.PluginID, meta.RuntimeDisplayName, meta.OfficialInstallURL)
	case "setup":
		content = fmt.Sprintf("# %s Setup\n\n1. Install %s from %s.\n2. Ensure the CLI executable is installed in your PATH or standard user bin directory, or choose its absolute path in Gian Settings.\n3. Sign in to the CLI in your terminal before starting a session.\n",
			meta.DisplayName, meta.RuntimeDisplayName, meta.OfficialInstallURL)
	case "usage":
		content = fmt.Sprintf("# %s Usage\n\nCreate an agent backed by `%s` and start a new coding session in any workspace. Gian streams live turns, tool approvals, diffs, and usage automatically.\n",
			meta.DisplayName, meta.PluginID)
	case "troubleshooting":
		content = fmt.Sprintf("# %s Troubleshooting\n\n- **CLI not found**: Verify %s is installed and executable, then use Settings -> Agents -> Check runtime or select its binary path.\n- **Authentication error**: Sign in with the %s CLI in a terminal and retry.\n",
			meta.DisplayName, meta.RuntimeDisplayName, meta.RuntimeDisplayName)
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "documentation not found"})
		return
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(content))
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
