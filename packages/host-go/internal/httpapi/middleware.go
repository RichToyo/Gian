package httpapi

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

const DesktopTokenHeader = "X-Gian-Desktop-Token"

// SessionTokenValidator resolves a web session token (from gian_session cookie or Bearer header)
// to a username.
type SessionTokenValidator func(token string) (username string, ok bool)

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func constantTimeEqual(actual, expected string) bool {
	if len(actual) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

// Desktop WebSockets require Origin. Native API clients may omit it, but any
// supplied Origin must unambiguously identify this desktop.
// For Company IM routes, preserves Cache-Control: no-store even on early 401 rejection (P1-2).
func requireDesktopClient(expectedToken, expectedOrigin string, next http.Handler) http.Handler {
	if expectedToken == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isCompanyIMPath(r.URL.Path) || isSendStatusPath(r.URL.Path) {
			w.Header().Set("Cache-Control", "no-store")
		}
		supplied := r.Header.Get(DesktopTokenHeader)
		if !constantTimeEqual(supplied, expectedToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "desktop_client_required"})
			return
		}
		origins := r.Header.Values("Origin")
		if r.URL.Path == "/ws" || (strings.HasPrefix(r.URL.Path, "/api/") && len(origins) != 0) {
			if len(origins) != 1 || expectedOrigin == "" || origins[0] != expectedOrigin {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "desktop_origin_required"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// staticFilesMiddleware serves static web assets from webDist BEFORE requireAuth
// using Go stdlib os.OpenRoot for kernel-level symlink/path confinement on BOTH
// regular assets AND SPA fallback index.html (P1-1).
// Reserved prefixes are classified AFTER path normalization (P2-2), and /menubar.html
// ALWAYS returns 503 when missing or when webDist is absent/inaccessible (P2-3).
func staticFilesMiddleware(webDist string, next http.Handler) (http.Handler, io.Closer) {
	var root *os.Root
	var closer io.Closer
	if strings.TrimSpace(webDist) != "" {
		if r, err := os.OpenRoot(webDist); err == nil {
			root = r
			closer = r
		}
	}

	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}

		reqPath := r.URL.Path
		if strings.Contains(reqPath, "\x00") || hasDotDotSegment(reqPath) {
			http.NotFound(w, r)
			return
		}

		// P2-2: Normalize path BEFORE classifying reserved prefixes so noncanonical
		// paths like //internal/unknown or /./internal/unknown can never reach SPA fallback.
		cleaned := path.Clean("/" + reqPath)
		if isReservedBackendPath(cleaned) {
			if reqPath != cleaned {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
				return
			}
			next.ServeHTTP(w, r)
			return
		}

		// P2-3: Preserve dedicated 503 for /menubar.html even when webDist is unset or inaccessible.
		if root == nil {
			if cleaned == "/menubar.html" {
				writeMenubarUnavailable(w, r.Method)
				return
			}
			next.ServeHTTP(w, r)
			return
		}

		rel := strings.TrimPrefix(cleaned, "/")
		if rel == "" {
			rel = "index.html"
		}

		if data, resolvedRel, ok := readConfinedFile(root, rel); ok {
			serveStaticBytes(w, r, resolvedRel, data)
			return
		}

		// Menubar entry MUST NEVER SPA-fallback to index.html.
		if cleaned == "/menubar.html" {
			writeMenubarUnavailable(w, r.Method)
			return
		}

		// SPA history fallback strictly confined through os.Root (rejects symlink escapes!).
		indexBytes, _, ok := readConfinedFile(root, "index.html")
		if !ok {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(indexBytes)
		}
	})
	return h, closer
}

func isReservedBackendPath(cleaned string) bool {
	return cleaned == "/api" ||
		strings.HasPrefix(cleaned, "/api/") ||
		cleaned == "/internal" ||
		strings.HasPrefix(cleaned, "/internal/") ||
		cleaned == "/integrations/pa" ||
		strings.HasPrefix(cleaned, "/integrations/pa/") ||
		cleaned == "/ws" ||
		cleaned == "/health"
}

func writeMenubarUnavailable(w http.ResponseWriter, method string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusServiceUnavailable)
	if method != http.MethodHead {
		_, _ = w.Write([]byte("Menubar entry is unavailable"))
	}
}

func readConfinedFile(root *os.Root, rel string) ([]byte, string, bool) {
	info, err := root.Stat(rel)
	if err != nil {
		return nil, "", false
	}
	target := rel
	if info.IsDir() {
		target = path.Join(rel, "index.html")
	}
	f, err := root.Open(target)
	if err != nil {
		return nil, "", false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		return nil, "", false
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, "", false
	}
	return data, target, true
}

func hasDotDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func serveStaticBytes(w http.ResponseWriter, r *http.Request, filePath string, data []byte) {
	w.Header().Set("Content-Type", staticContentType(filePath))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func staticContentType(filePath string) string {
	ext := strings.ToLower(filepath.Ext(filePath))
	switch ext {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".ico":
		return "image/x-icon"
	case ".woff":
		return "font/woff"
	case ".woff2":
		return "font/woff2"
	case ".ttf":
		return "font/ttf"
	default:
		if mt := mime.TypeByExtension(ext); mt != "" {
			return mt
		}
		return "application/octet-stream"
	}
}

var publicAuthPaths = map[string]bool{
	"/api/auth/login": true,
	"/api/auth/me":    true,
	"/health":         true,
	"/ws":             true,
}

// requireAuth enforces Web Auth (gian_session cookie or Authorization: Bearer) when
// GIAN_AUTH_REQUIRED === "true", bypassing the exact public path allowlist.
func requireAuth(authRequired bool, validate SessionTokenValidator, next http.Handler) http.Handler {
	if !authRequired {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isCompanyIMPath(r.URL.Path) || isSendStatusPath(r.URL.Path) {
			w.Header().Set("Cache-Control", "no-store")
		}
		if publicAuthPaths[r.URL.Path] {
			next.ServeHTTP(w, r)
			return
		}
		if token := extractSessionToken(r); token != "" && validate != nil {
			if _, ok := validate(token); ok {
				next.ServeHTTP(w, r)
				return
			}
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
	})
}

// Delivery queries always need a valid session or configured desktop credential,
// even on a Host where ordinary loopback session reads allow development access.
func requireSendStatusAuth(validate SessionTokenValidator, desktopToken string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isSendStatusPath(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if desktopToken != "" && constantTimeEqual(r.Header.Get(DesktopTokenHeader), desktopToken) {
			next.ServeHTTP(w, r)
			return
		}
		if token := extractSessionToken(r); token != "" && validate != nil {
			if _, ok := validate(token); ok {
				next.ServeHTTP(w, r)
				return
			}
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
	})
}

// Delivery queries use the existing session and desktop authentication machinery.
// Apply no-store before auth so denied responses cannot be cached either.
func isSendStatusPath(p string) bool {
	// URL.Path is decoded before middleware runs. Cover escaped slashes in
	// either path parameter as well as ordinary IDs.
	return strings.HasPrefix(p, "/api/sessions/") && strings.Contains(p[len("/api/sessions/"):], "/sends/")
}

func extractSessionToken(r *http.Request) string {
	if c, err := r.Cookie("gian_session"); err == nil && c.Value != "" {
		return c.Value
	}
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimPrefix(auth, "Bearer ")
	}
	return ""
}

// isCompanyIMPath matches Company IM endpoints while excluding 0.7.9 IM translation
// routes (/api/im/{channelId}/translation/*) so headers/middleware never collide.
func isCompanyIMPath(p string) bool {
	if !strings.HasPrefix(p, "/api/im/") {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(p, "/api/im/"), "/")
	if len(parts) >= 2 && parts[1] == "translation" {
		return false
	}
	return true
}

// companyIMGuard enforces the exact Company IM loopback + Host authority + Origin +
// no-store + strict query invariants ONLY on explicitly registered Company IM routes (P1-2).
func companyIMGuard(host, expectedOrigin string, allowPagedQuery bool, next http.HandlerFunc) http.HandlerFunc {
	var expectedHost string
	if u, err := url.Parse(expectedOrigin); err == nil {
		expectedHost = u.Host
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !config.IsLoopbackHost(host) {
			writeJSON(w, http.StatusForbidden, map[string]string{"code": "IM_LOCAL_ONLY"})
			return
		}
		if expectedHost != "" && !strings.EqualFold(r.Host, expectedHost) {
			writeJSON(w, http.StatusForbidden, map[string]string{"code": "IM_LOCAL_ONLY"})
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && expectedOrigin != "" && !strings.EqualFold(origin, expectedOrigin) {
			writeJSON(w, http.StatusForbidden, map[string]string{"code": "IM_LOCAL_ONLY"})
			return
		}
		if !allowPagedQuery && (r.URL.RawQuery != "" || strings.Contains(r.RequestURI, "?")) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"code": "INVALID_ARGUMENT"})
			return
		}
		next(w, r)
	}
}
