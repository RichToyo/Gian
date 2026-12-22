package catalog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"sync/atomic"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
)

var ErrUpstreamForbidden = errors.New("catalog: upstream HTTP 403 Forbidden")

func githubResponseError(resp *http.Response) error {
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	if githubRateLimited(resp) {
		return fmt.Errorf("%w: HTTP %d", ErrUpstreamRateLimited, resp.StatusCode)
	}
	if resp.StatusCode == http.StatusForbidden {
		return ErrUpstreamForbidden
	}
	return fmt.Errorf("%w: HTTP %d", ErrNetworkUnavailable, resp.StatusCode)
}

// Only consume a body on a failed request. Never forward upstream text to the UI.
func githubRateLimited(resp *http.Response) bool {
	if resp.StatusCode != http.StatusForbidden {
		return resp.StatusCode == http.StatusTooManyRequests
	}
	if resp.Header.Get("X-RateLimit-Remaining") == "0" {
		return true
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	return desktop.GitHubRateLimited(resp.Header, body)
}

const catalogWorkers = 8

// The signature is checked before fan-out. Workers only fill independent slots;
// verification, sequence binding and activation stay on the calling goroutine.
func fetchCatalogFiles(ctx context.Context, entries []CatalogAssetEntry, fetch func(context.Context, string, int64) ([]byte, error)) (map[string][]byte, error) {
	if len(entries) == 0 || len(entries) > MaxCatalogFiles {
		return nil, fmt.Errorf("%w: invalid manifest length", ErrInvalidCatalogBundle)
	}
	remaining := int64(MaxCatalogBundleBytes)
	for _, entry := range entries {
		if _, err := ValidateCanonicalRelPath(entry.Path); err != nil || entry.Size < 0 || entry.Size > remaining {
			return nil, fmt.Errorf("%w: invalid manifest entry %q", ErrInvalidCatalogBundle, entry.Path)
		}
		remaining -= entry.Size
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var next atomic.Int32
	var wg sync.WaitGroup
	results := make([][]byte, len(entries))
	for range min(len(entries), catalogWorkers) {
		wg.Go(func() {
			for ctx.Err() == nil {
				i := int(next.Add(1)) - 1
				if i >= len(entries) {
					return
				}
				entry := entries[i]
				raw, err := fetch(ctx, entry.Path, entry.Size)
				if err != nil {
					cancel(err)
					return
				}
				if int64(len(raw)) != entry.Size {
					cancel(fmt.Errorf("%w: size mismatch for %q", ErrChecksumMismatch, entry.Path))
					return
				}
				results[i] = raw
			}
		})
	}
	wg.Wait()
	if err := context.Cause(ctx); err != nil {
		return nil, err
	}
	files := make(map[string][]byte, len(entries))
	for i, entry := range entries {
		files[entry.Path] = results[i]
	}
	return files, nil
}
