package desktop

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	GitHubBrokerPath            = "/v1/release-metadata"
	gitHubBrokerMaxRequestBytes = 8 * 1024
	gitHubBrokerMaxJSONBytes    = 512 * 1024
	gitHubBrokerMaxCatalogBytes = 16 * 1024 * 1024
	gitHubBrokerMaxReleaseBytes = 64 * 1024 * 1024

	// Operation-specific timeouts matching packages/host/src/agents/github-release-fetch.ts
	// and packages/host/src/catalog/broker-client.ts (P1-17):
	// - list / tag metadata: 2s
	// - latest-catalog AND catalog-asset: 4s
	// - release-asset (large binary archives): 30s
	GitHubTimeoutMetadata = 2 * time.Second
	GitHubTimeoutCatalog  = 4 * time.Second
	GitHubTimeoutRelease  = 30 * time.Second
)

// GitHubReleaseRequest matches Section 4.6 Broker 1 request variants.
type GitHubReleaseRequest struct {
	Operation   string `json:"operation"`
	Repository  string `json:"repository"`
	Tag         string `json:"tag,omitempty"`
	Asset       string `json:"asset,omitempty"`
	IfNoneMatch string `json:"ifNoneMatch,omitempty"`
}

// GitHubReleaseResponse captures JSON/binary response payload, status, and ETag.
type GitHubReleaseResponse struct {
	StatusCode  int
	NotModified bool
	ETag        string
	ContentType string
	Body        []byte
}

// GitHubBrokerClient calls Electron's GitHub Release Metadata UDS broker
// (GIAN_DESKTOP_GITHUB_BROKER_SOCKET -> POST /v1/release-metadata).
type GitHubBrokerClient struct {
	socketPath string
	client     *http.Client
}

// NewGitHubBrokerClient creates a client for the GitHub Release Metadata Broker.
// When socketPath is empty, all calls fail cleanly with ErrBrokerUnavailable.
func NewGitHubBrokerClient(socketPath string) *GitHubBrokerClient {
	trimmed := strings.TrimSpace(socketPath)
	var client *http.Client
	if trimmed != "" {
		// Per-operation timeouts are enforced via context.WithTimeout in Fetch.
		client = newUnixHTTPClient(trimmed, 0)
	}
	return &GitHubBrokerClient{
		socketPath: trimmed,
		client:     client,
	}
}

// Available reports whether the broker socket path is configured.
func (c *GitHubBrokerClient) Available() bool {
	return c != nil && c.socketPath != ""
}

// TimeoutForOperation returns the normative timeout budget for a GitHub broker operation.
func TimeoutForOperation(op string) time.Duration {
	switch op {
	case "latest-catalog", "catalog-asset":
		return GitHubTimeoutCatalog
	case "release-asset":
		return GitHubTimeoutRelease
	default:
		return GitHubTimeoutMetadata
	}
}

// Fetch sends a release-metadata request over the Desktop Unix domain socket
// using operation-specific timeouts (2s metadata, 4s latest-catalog & catalog-asset,
// 30s release-asset) and validates JSON syntax for metadata responses (P1-17).
func (c *GitHubBrokerClient) Fetch(ctx context.Context, req GitHubReleaseRequest) (GitHubReleaseResponse, error) {
	if c == nil {
		return GitHubReleaseResponse{}, ErrBrokerUnavailable
	}
	if err := validateNonEmptySocket(c.socketPath); err != nil {
		return GitHubReleaseResponse{}, err
	}
	if err := validateGitHubRequest(req); err != nil {
		return GitHubReleaseResponse{}, err
	}

	maxResp := int64(gitHubBrokerMaxJSONBytes)
	isJSONMetadata := true
	switch req.Operation {
	case "catalog-asset":
		maxResp = gitHubBrokerMaxCatalogBytes
		isJSONMetadata = false
	case "release-asset":
		maxResp = gitHubBrokerMaxReleaseBytes
		isJSONMetadata = false
	}

	opCtx, cancel := context.WithTimeout(ctx, TimeoutForOperation(req.Operation))
	defer cancel()

	res, err := postUnixJSON(opCtx, c.client, "github", GitHubBrokerPath, req, gitHubBrokerMaxRequestBytes, maxResp)
	if err != nil {
		return GitHubReleaseResponse{}, err
	}

	if res.StatusCode == http.StatusNotModified {
		return GitHubReleaseResponse{
			StatusCode:  http.StatusNotModified,
			NotModified: true,
			ETag:        res.Header.Get("ETag"),
		}, nil
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return GitHubReleaseResponse{}, parseSimpleBrokerError("github", res.StatusCode, res.Body)
	}
	if isJSONMetadata && !json.Valid(res.Body) {
		return GitHubReleaseResponse{}, fmt.Errorf("desktop github broker: metadata operation %q returned malformed JSON", req.Operation)
	}

	return GitHubReleaseResponse{
		StatusCode:  res.StatusCode,
		ETag:        res.Header.Get("ETag"),
		ContentType: res.Header.Get("Content-Type"),
		Body:        res.Body,
	}, nil
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateGitHubRequest(req GitHubReleaseRequest) error {
	if strings.TrimSpace(req.Repository) == "" || hasControlChar(req.Repository) {
		return fmt.Errorf("%w: repository is required and must not contain control characters", errInvalidArgument)
	}
	if hasControlChar(req.Tag) || hasControlChar(req.Asset) {
		return fmt.Errorf("%w: tag and asset must not contain control characters", errInvalidArgument)
	}
	switch req.Operation {
	case "latest-catalog":
		if len(req.IfNoneMatch) > 256 || hasControlChar(req.IfNoneMatch) {
			return fmt.Errorf("%w: invalid ifNoneMatch", errInvalidArgument)
		}
	case "catalog-asset", "release-asset":
		if strings.TrimSpace(req.Tag) == "" || strings.TrimSpace(req.Asset) == "" {
			return fmt.Errorf("%w: tag and asset are required for %s", errInvalidArgument, req.Operation)
		}
	case "list":
		// repository only
	case "tag":
		if strings.TrimSpace(req.Tag) == "" {
			return fmt.Errorf("%w: tag is required for tag operation", errInvalidArgument)
		}
	default:
		return fmt.Errorf("%w: unsupported github broker operation %q", errInvalidArgument, req.Operation)
	}
	return nil
}
