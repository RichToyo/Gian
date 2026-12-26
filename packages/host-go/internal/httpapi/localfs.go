package httpapi

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/localfs"
)

func registerLocalFSRoutes(mux *http.ServeMux, cfg config.Config, origin string) {
	expected, err := url.Parse(origin)
	local := err == nil && config.IsLoopbackHost(cfg.Host) && config.IsLoopbackHost(expected.Hostname()) &&
		expected.Scheme == "http" && origin == "http://"+expected.Host
	slots := make(chan struct{}, 4)
	register := func(path string, keys ...string) {
		mux.HandleFunc("GET /api/local-fs/"+path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			// requireDesktopClient checks the token before this mux, but is
			// a pass-through on unmanaged Hosts. Never enable local files there.
			if strings.TrimSpace(cfg.DesktopToken) == "" || len(r.Header.Values(DesktopTokenHeader)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "desktop_client_required"})
				return
			}
			if !local || !localFSRequest(r, expected.Host, origin) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "desktop_origin_required"})
				return
			}
			q, err := url.ParseQuery(r.URL.RawQuery)
			if err != nil || !validLocalFSQuery(q, keys) {
				writeLocalFSError(w, localfs.ErrInvalid)
				return
			}
			serveLocalFS(w, r.Context(), slots, func(ctx context.Context) (any, error) {
				return runLocalFS(ctx, path, q)
			})
		})
	}
	register("roots")
	register("list", "path", "includeHidden", "limit", "cursor")
	register("search", "root", "q", "nfd", "includeHidden", "includeIgnored", "limit")
}

func localFSRequest(r *http.Request, host, origin string) bool {
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !net.ParseIP(peer).IsLoopback() || !strings.EqualFold(r.Host, host) {
		return false
	}
	if origins := r.Header.Values("Origin"); len(origins) > 0 && (len(origins) != 1 || !strings.EqualFold(origins[0], origin)) {
		return false
	}
	if sites := r.Header.Values("Sec-Fetch-Site"); len(sites) > 0 && (len(sites) != 1 || sites[0] != "same-origin") {
		return false
	}
	for name := range r.Header {
		if name == "Forwarded" || name == "Via" || name == "X-Real-Ip" || strings.HasPrefix(name, "X-Forwarded-") || strings.HasPrefix(name, "X-Gian-Remote-") {
			return false
		}
	}
	return true
}

func validLocalFSQuery(q url.Values, keys []string) bool {
	for key, values := range q {
		if !slices.Contains(keys, key) || len(values) != 1 {
			return false
		}
		if (key == "includeHidden" || key == "includeIgnored") && values[0] != "true" && values[0] != "false" {
			return false
		}
	}
	return true
}

func runLocalFS(ctx context.Context, path string, q url.Values) (any, error) {
	if path == "roots" {
		roots, err := localfs.Roots()
		return map[string]any{"roots": roots}, err
	}
	limit := 500
	if path == "search" {
		limit = 100
	}
	if q.Has("limit") {
		n, err := strconv.Atoi(q.Get("limit"))
		if err != nil {
			return nil, localfs.ErrInvalid
		}
		limit = n
	}
	hidden := q.Get("includeHidden") == "true"
	if path == "list" {
		return localfs.List(ctx, q.Get("path"), hidden, limit, q.Get("cursor"))
	}
	return localfs.Search(ctx, localfs.SearchOptions{
		Root: q.Get("root"), Query: q.Get("q"), Decomposed: q.Get("nfd"), IncludeHidden: hidden,
		IncludeIgnored: q.Get("includeIgnored") == "true", Limit: limit,
	})
}

func serveLocalFS(w http.ResponseWriter, ctx context.Context, slots chan struct{}, run func(context.Context) (any, error)) {
	// A blocked filesystem syscall cannot be interrupted by context. Bound both
	// the HTTP wait and the number of workers, even after client disconnects.
	select {
	case slots <- struct{}{}:
	default:
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "busy"})
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	type response struct {
		payload any
		err     error
	}
	done := make(chan response, 1)
	go func() {
		defer func() { <-slots }()
		payload, err := run(ctx)
		done <- response{payload, err}
	}()
	select {
	case result := <-done:
		if result.err != nil {
			writeLocalFSError(w, result.err)
			return
		}
		writeJSON(w, http.StatusOK, result.payload)
	case <-ctx.Done():
		writeLocalFSError(w, ctx.Err())
	}
}

func writeLocalFSError(w http.ResponseWriter, err error) {
	status, code := http.StatusInternalServerError, "internal_error"
	switch {
	case errors.Is(err, localfs.ErrNotFolder), errors.Is(err, syscall.ENOTDIR):
		status, code = http.StatusBadRequest, "not_a_folder"
	case errors.Is(err, localfs.ErrInvalid), errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.ENAMETOOLONG):
		status, code = http.StatusBadRequest, "invalid_argument"
	case errors.Is(err, os.ErrPermission):
		status, code = http.StatusForbidden, "permission_denied"
	case errors.Is(err, os.ErrNotExist):
		status, code = http.StatusNotFound, "not_found"
	case errors.Is(err, localfs.ErrTooLarge):
		status, code = http.StatusRequestEntityTooLarge, "scan_limit"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		status, code = http.StatusGatewayTimeout, "timed_out"
	}
	writeJSON(w, status, map[string]string{"error": code})
}
