package im

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ErrStaleEnrollment indicates a request was aborted because the active company
// enrollment changed or was cleared before dispatch/completion (P0-1).
var ErrStaleEnrollment = errors.New("im: stale company enrollment generation")

// ErrImportUnsupported indicates the remote Gian-IM server does not implement
// POST /v1/conversations/{id}/messages/import (HTTP 404).
var ErrImportUnsupported = errors.New("im: server does not support message import")

// MaxImportMessagesBatch is the maximum number of items per ImportMessages call.
const MaxImportMessagesBatch = 100

// credentialSnapshot is an immutable credentials record. Once constructed, its
// fields and privKey slice are NEVER mutated in place, eliminating data races
// between ClearCredentials and concurrent HTTP/WS signing (P1-5).
type credentialSnapshot struct {
	enrollmentID string
	deviceID     string
	memberID     string
	baseURL      string
	privKey      ed25519.PrivateKey
}

func (s *credentialSnapshot) String() string {
	if s == nil {
		return "credentialSnapshot<nil>"
	}
	return fmt.Sprintf("credentialSnapshot{enrollment_id:%q, device_id:%q, member_id:%q, privKey:[REDACTED]}",
		s.enrollmentID, s.deviceID, s.memberID)
}

func (s *credentialSnapshot) GoString() string { return s.String() }
func (s *credentialSnapshot) Format(st fmt.State, _ rune) {
	_, _ = io.WriteString(st, s.String())
}

// CompanyClientOptions configures the Gian-IM v0.1 HTTP wire client.
type CompanyClientOptions struct {
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
	Now        func() time.Time
}

// CompanyClient implements the Gian-IM v0.1 REST protocol.
// with Ed25519 request signing, strict Idempotency-Key support, no-redirect
// enforcement, bounded 32 MiB responses, enrollment generation binding (P0-1),
// race-free immutable credential snapshots (P1-5), and strict PR #14 send-ack
// verification (P1-8).
type CompanyClient struct {
	mu           sync.RWMutex
	baseURL      string
	creds        *credentialSnapshot
	clockOffset  time.Duration
	httpClient   *http.Client
	nowFn        func() time.Time
	maxBodyBytes int64
}

// NewCompanyClient constructs a hardened Gian-IM v0.1 HTTP client.
func NewCompanyClient(opts CompanyClientOptions) (*CompanyClient, error) {
	base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if base != "" {
		norm, err := ValidateServerURL(base)
		if err != nil {
			return nil, err
		}
		base = norm
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	hc := opts.HTTPClient
	if hc == nil {
		hc = &http.Client{
			Timeout: timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("im: redirects are forbidden by security policy")
			},
		}
	} else {
		copied := *hc
		if copied.Timeout <= 0 {
			copied.Timeout = timeout
		}
		copied.CheckRedirect = func(*http.Request, []*http.Request) error {
			return errors.New("im: redirects are forbidden by security policy")
		}
		hc = &copied
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &CompanyClient{
		baseURL:      base,
		httpClient:   hc,
		nowFn:        nowFn,
		maxBodyBytes: MaxResponseBytes,
	}, nil
}

// SetBaseURL updates the target Gian-IM server origin.
func (c *CompanyClient) SetBaseURL(raw string) error {
	norm, err := ValidateServerURL(raw)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.baseURL = norm
	if c.creds != nil {
		// Replace with a new immutable snapshot reflecting the updated base URL.
		cp := *c.creds
		cp.baseURL = norm
		c.creds = &cp
	}
	c.mu.Unlock()
	return nil
}

// BaseURL returns the configured Gian-IM server origin.
func (c *CompanyClient) BaseURL() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.baseURL
}

// SetCredentials atomically installs an immutable Ed25519 credential snapshot.
func (c *CompanyClient) SetCredentials(deviceID, memberID string, priv ed25519.PrivateKey) {
	c.SetCredentialsForEnrollment("", deviceID, memberID, priv)
}

// SetCredentialsForEnrollment binds an immutable Ed25519 credential snapshot to an
// explicit enrollmentID generation (P0-1, P1-5).
func (c *CompanyClient) SetCredentialsForEnrollment(enrollmentID, deviceID, memberID string, priv ed25519.PrivateKey) {
	var privCopy ed25519.PrivateKey
	if len(priv) == ed25519.PrivateKeySize {
		privCopy = append(ed25519.PrivateKey(nil), priv...)
	}
	c.mu.Lock()
	if deviceID != "" && len(privCopy) == ed25519.PrivateKeySize {
		c.creds = &credentialSnapshot{
			enrollmentID: enrollmentID,
			deviceID:     deviceID,
			memberID:     memberID,
			baseURL:      c.baseURL,
			privKey:      privCopy,
		}
	} else {
		c.creds = nil
	}
	c.mu.Unlock()
}

// ClearCredentials atomically detaches the active credential snapshot without
// mutating any slice concurrently referenced by in-flight signing calls (P1-5).
func (c *CompanyClient) ClearCredentials() {
	c.mu.Lock()
	c.creds = nil
	c.clockOffset = 0
	c.mu.Unlock()
}

// Credentials returns a safe snapshot of the enrolled device/member IDs (never exposes private key).
func (c *CompanyClient) Credentials() (deviceID, memberID string, ready bool) {
	c.mu.RLock()
	snap := c.creds
	c.mu.RUnlock()
	if snap == nil {
		return "", "", false
	}
	return snap.deviceID, snap.memberID, snap.deviceID != "" && len(snap.privKey) == ed25519.PrivateKeySize
}

// EnrollmentID returns the active credential snapshot's enrollment generation ID.
func (c *CompanyClient) EnrollmentID() string {
	c.mu.RLock()
	snap := c.creds
	c.mu.RUnlock()
	if snap == nil {
		return ""
	}
	return snap.enrollmentID
}

// AdjustClockOffset calibrates local signing timestamps against observed server_time.
func (c *CompanyClient) AdjustClockOffset(serverTime time.Time) {
	if serverTime.IsZero() {
		return
	}
	localNow := c.nowFn().UTC()
	offset := serverTime.UTC().Sub(localNow)
	c.mu.Lock()
	c.clockOffset = offset
	c.mu.Unlock()
}

type enrollmentCtxKey struct{}

// WithExpectedEnrollment binds an outgoing CompanyClient call to a specific enrollment
// generation; if the active credentials no longer match, dispatch is aborted with
// ErrStaleEnrollment before touching the network (P0-1).
func WithExpectedEnrollment(ctx context.Context, enrollmentID string) context.Context {
	return context.WithValue(ctx, enrollmentCtxKey{}, enrollmentID)
}

func expectedEnrollmentFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(enrollmentCtxKey{}).(string); ok {
		return v
	}
	return ""
}

func (c *CompanyClient) captureSigningState(ctx context.Context) (*credentialSnapshot, string, time.Duration, error) {
	c.mu.RLock()
	snap := c.creds
	base := c.baseURL
	offset := c.clockOffset
	c.mu.RUnlock()

	if snap == nil || snap.deviceID == "" || len(snap.privKey) != ed25519.PrivateKeySize {
		return nil, "", 0, NewHostError(HostErrNotEnrolled, errors.New("company client has no signing credentials"))
	}
	if wantEnr := expectedEnrollmentFromContext(ctx); wantEnr != "" && snap.enrollmentID != wantEnr {
		return nil, "", 0, ErrStaleEnrollment
	}
	if snap.baseURL != "" {
		base = snap.baseURL
	}
	if base == "" {
		return nil, "", 0, NewHostError(HostErrNotEnrolled, errors.New("company server_url not configured"))
	}
	return snap, base, offset, nil
}

func (c *CompanyClient) doJSON(
	ctx context.Context,
	method string,
	path string,
	query url.Values,
	reqBody any,
	signed bool,
	idempotencyKey string,
	out any,
) (int, bool, *credentialSnapshot, error) {
	var (
		snap   *credentialSnapshot
		base   string
		offset time.Duration
		err    error
	)
	if signed {
		snap, base, offset, err = c.captureSigningState(ctx)
		if err != nil {
			return 0, false, nil, err
		}
	} else {
		c.mu.RLock()
		base = c.baseURL
		c.mu.RUnlock()
		if base == "" {
			return 0, false, nil, NewHostError(HostErrNotEnrolled, errors.New("company server_url not configured"))
		}
	}

	fullURL := base + path
	if len(query) > 0 {
		fullURL += "?" + query.Encode()
	}

	var bodyBytes []byte
	if reqBody != nil {
		bodyBytes, err = json.Marshal(reqBody)
		if err != nil {
			return 0, false, snap, fmt.Errorf("im: encode request body: %w", err)
		}
	}

	var bodyReader io.Reader
	if len(bodyBytes) > 0 {
		bodyReader = bytes.NewReader(bodyBytes)
	}
	req, err := http.NewRequestWithContext(ctx, method, fullURL, bodyReader)
	if err != nil {
		return 0, false, snap, fmt.Errorf("im: build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	if len(bodyBytes) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if strings.TrimSpace(idempotencyKey) != "" {
		req.Header.Set(HeaderIdempotencyKey, strings.TrimSpace(idempotencyKey))
	}
	if signed {
		if err := SignRequest(req, snap.deviceID, snap.privKey, bodyBytes, c.nowFn().UTC().Add(offset)); err != nil {
			return 0, false, snap, err
		}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, false, snap, fmt.Errorf("im: http %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, c.maxBodyBytes+1))
	if err != nil {
		return resp.StatusCode, false, snap, fmt.Errorf("im: read response body: %w", err)
	}
	if int64(len(raw)) > c.maxBodyBytes {
		return resp.StatusCode, false, snap, &ServerError{
			Status:  resp.StatusCode,
			Code:    CodePayloadTooLarge,
			Message: "remote response exceeded 32 MiB limit",
		}
	}

	replayed := strings.EqualFold(resp.Header.Get(HeaderIdempotentReplayed), "true")
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		se := decodeServerError(resp.StatusCode, raw)
		if se.Code == CodeAuthTimestampSkew {
			if dateHdr := resp.Header.Get("Date"); dateHdr != "" {
				if serverTime, perr := http.ParseTime(dateHdr); perr == nil {
					c.AdjustClockOffset(serverTime)
				}
			}
		}
		return resp.StatusCode, replayed, snap, se
	}

	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, replayed, snap, fmt.Errorf("im: decode response JSON: %w", err)
		}
	}
	return resp.StatusCode, replayed, snap, nil
}

func decodeServerError(status int, raw []byte) *ServerError {
	var env WireErrorEnvelope
	if len(raw) > 0 && json.Unmarshal(raw, &env) == nil && env.Error.Code != "" {
		cleanCode := sanitizeSingleLineUTF8(string(env.Error.Code), 64)
		cleanMsg := sanitizeSingleLineUTF8(env.Error.Message, 192)
		if cleanCode != "" {
			return &ServerError{
				Status:  status,
				Code:    ServerErrorCode(cleanCode),
				Message: cleanMsg,
				Details: env.Error.Details,
			}
		}
	}
	code := CodeInternalError
	switch status {
	case http.StatusBadRequest:
		code = CodeInvalidArgument
	case http.StatusUnauthorized:
		code = CodeAuthInvalidSignature
	case http.StatusForbidden:
		code = CodeForbidden
	case http.StatusNotFound:
		code = CodeNotFound
	case http.StatusConflict:
		code = CodeConflict
	case http.StatusGone:
		code = CodeEnrollmentCodeExpired
	case http.StatusRequestEntityTooLarge:
		code = CodePayloadTooLarge
	case http.StatusTooManyRequests:
		code = CodeRateLimited
	case http.StatusServiceUnavailable:
		code = CodeServiceUnavailable
	}
	return &ServerError{
		Status:  status,
		Code:    code,
		Message: http.StatusText(status),
	}
}

// --- All 17 Gian-IM v0.1 REST Endpoint Methods ---

// 1. GET /healthz
type WireHealthzResponse struct {
	Status  string `json:"status"`
	Version string `json:"version"`
	DB      string `json:"db"`
}

func (c *CompanyClient) Healthz(ctx context.Context) (WireHealthzResponse, error) {
	var out WireHealthzResponse
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/healthz", nil, nil, false, "", &out)
	return out, err
}

// 2. POST /v1/enroll
type WireEnrollRequest struct {
	EnrollmentCode string         `json:"enrollment_code"`
	PublicKey      string         `json:"public_key"`
	DeviceLabel    string         `json:"device_label"`
	Platform       DevicePlatform `json:"platform"`
}

type WireEnrollResponse struct {
	CompanyID string            `json:"company_id,omitempty"`
	DeviceID  string            `json:"device_id"`
	MemberID  string            `json:"member_id"`
	Member    WireMember        `json:"member"`
	Device    WireTrustedDevice `json:"device"`
}

func (c *CompanyClient) Enroll(ctx context.Context, req WireEnrollRequest) (WireEnrollResponse, error) {
	var out WireEnrollResponse
	_, _, _, err := c.doJSON(ctx, http.MethodPost, "/v1/enroll", nil, req, false, "", &out)
	return out, err
}

// 3. GET /v1/me
type WireMeResponse struct {
	CompanyID  string            `json:"company_id,omitempty"`
	Member     WireMember        `json:"member"`
	Device     WireTrustedDevice `json:"device"`
	HostedBots []WireMember      `json:"hosted_bots"`
	LatestSeq  uint64            `json:"latest_seq"`
}

func (c *CompanyClient) GetMe(ctx context.Context) (WireMeResponse, error) {
	var out WireMeResponse
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/v1/me", nil, nil, true, "", &out)
	if out.HostedBots == nil {
		out.HostedBots = []WireMember{}
	}
	return out, err
}

// 4. GET /v1/members
type ListMembersFilter struct {
	Kind         MemberKind
	Status       MemberStatus
	HostDeviceID string
}

type WireMembersResponse struct {
	Members []WireMember `json:"members"`
}

func (c *CompanyClient) ListMembers(ctx context.Context, filter ListMembersFilter) ([]WireMember, error) {
	q := url.Values{}
	if filter.Kind != "" {
		q.Set("kind", string(filter.Kind))
	}
	if filter.Status != "" {
		q.Set("status", string(filter.Status))
	}
	if strings.TrimSpace(filter.HostDeviceID) != "" {
		q.Set("host_device_id", strings.TrimSpace(filter.HostDeviceID))
	}
	var out WireMembersResponse
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/v1/members", q, nil, true, "", &out)
	if out.Members == nil {
		out.Members = []WireMember{}
	}
	return out.Members, err
}

// 5. POST /v1/bots
type WireOnboardBotRequest struct {
	Handle      string          `json:"handle"`
	DisplayName string          `json:"display_name"`
	AvatarURL   *string         `json:"avatar_url,omitempty"`
	HostLabel   *string         `json:"host_label,omitempty"`
	Metadata    json.RawMessage `json:"metadata,omitempty"`
}

type WireBotResponse struct {
	Bot WireMember `json:"bot"`
}

func (c *CompanyClient) OnboardBot(ctx context.Context, req WireOnboardBotRequest, idempotencyKey string) (WireMember, bool, error) {
	var out WireBotResponse
	_, replayed, _, err := c.doJSON(ctx, http.MethodPost, "/v1/bots", nil, req, true, idempotencyKey, &out)
	return out.Bot, replayed, err
}

// 5b. PATCH /v1/bots/{botId}
type WireUpdateBotRequest struct {
	DisplayName *string         `json:"display_name,omitempty"`
	AvatarURL   *string         `json:"avatar_url,omitempty"`
	HostLabel   *string         `json:"host_label,omitempty"`
	Metadata    json.RawMessage `json:"metadata,omitempty"`
}

func (c *CompanyClient) UpdateBot(ctx context.Context, botID string, req WireUpdateBotRequest) (WireMember, error) {
	var out WireBotResponse
	path := "/v1/bots/" + url.PathEscape(botID)
	_, _, _, err := c.doJSON(ctx, http.MethodPatch, path, nil, req, true, "", &out)
	return out.Bot, err
}

// 6. DELETE /v1/bots/{botId}
func (c *CompanyClient) OffboardBot(ctx context.Context, botID string) (WireMember, error) {
	var out WireBotResponse
	path := "/v1/bots/" + url.PathEscape(botID)
	_, _, _, err := c.doJSON(ctx, http.MethodDelete, path, nil, nil, true, "", &out)
	return out.Bot, err
}

// 7. GET /v1/conversations
type WireConversationsResponse struct {
	Conversations []WireConversationSummary `json:"conversations"`
}

func (c *CompanyClient) ListConversations(ctx context.Context) ([]WireConversationSummary, error) {
	var out WireConversationsResponse
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/v1/conversations", nil, nil, true, "", &out)
	if out.Conversations == nil {
		out.Conversations = []WireConversationSummary{}
	}
	return out.Conversations, err
}

type WirePublicChannel struct {
	Conversation WireConversation `json:"conversation"`
	MemberCount  int              `json:"member_count"`
	Joined       bool             `json:"joined"`
}

func (c *CompanyClient) ListDiscoverableChannels(ctx context.Context, query string) ([]WirePublicChannel, error) {
	q := url.Values{}
	if strings.TrimSpace(query) != "" {
		q.Set("q", strings.TrimSpace(query))
	}
	var out struct {
		Channels []WirePublicChannel `json:"channels"`
	}
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/v1/channels/discoverable", q, nil, true, "", &out)
	if out.Channels == nil {
		out.Channels = []WirePublicChannel{}
	}
	return out.Channels, err
}

// 8. POST /v1/conversations
type WireCreateChannelRequest struct {
	Name         string   `json:"name"`
	Topic        *string  `json:"topic,omitempty"`
	MemberIDs    []string `json:"member_ids"`
	AsBotID      *string  `json:"as_bot_id,omitempty"`
	Discoverable bool     `json:"discoverable"`
}

type WireConversationResponse struct {
	Conversation WireConversation `json:"conversation"`
}

func (c *CompanyClient) CreateChannel(ctx context.Context, req WireCreateChannelRequest, idempotencyKey string) (WireConversation, bool, error) {
	var out WireConversationResponse
	_, replayed, _, err := c.doJSON(ctx, http.MethodPost, "/v1/conversations", nil, req, true, idempotencyKey, &out)
	return out.Conversation, replayed, err
}

// 9. POST /v1/conversations/dm
type WireGetOrCreateDMRequest struct {
	PeerMemberID string  `json:"peer_member_id"`
	AsBotID      *string `json:"as_bot_id,omitempty"`
}

type WireDMResponse struct {
	Conversation WireConversation `json:"conversation"`
	Created      bool             `json:"created"`
}

func (c *CompanyClient) GetOrCreateDM(ctx context.Context, req WireGetOrCreateDMRequest, idempotencyKey string) (WireDMResponse, bool, error) {
	var out WireDMResponse
	_, replayed, _, err := c.doJSON(ctx, http.MethodPost, "/v1/conversations/dm", nil, req, true, idempotencyKey, &out)
	return out, replayed, err
}

// 10. GET /v1/conversations/{id}
// Matches Gian-IM server/internal/model/model.go ConversationMember verbatim.
type WireConversationMember struct {
	ConversationID  string    `json:"conversation_id"`
	MemberID        string    `json:"member_id"`
	JoinedAt        Timestamp `json:"joined_at"`
	AddedByMemberID string    `json:"added_by_member_id"`
}

type WireConversationDetailResponse struct {
	Conversation WireConversation         `json:"conversation"`
	Members      []WireConversationMember `json:"members"`
	ReadCursors  []WireReadCursor         `json:"read_cursors"`
}

func (c *CompanyClient) GetConversation(ctx context.Context, conversationID string) (WireConversationDetailResponse, error) {
	var out WireConversationDetailResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID)
	_, _, _, err := c.doJSON(ctx, http.MethodGet, path, nil, nil, true, "", &out)
	if out.Members == nil {
		out.Members = []WireConversationMember{}
	}
	if out.ReadCursors == nil {
		out.ReadCursors = []WireReadCursor{}
	}
	return out, err
}

// 11. PATCH /v1/conversations/{id}
type WireUpdateConversationRequest struct {
	Name         *string `json:"name,omitempty"`
	Topic        *string `json:"topic,omitempty"`
	AsBotID      *string `json:"as_bot_id,omitempty"`
	Discoverable *bool   `json:"discoverable,omitempty"`
}

func (c *CompanyClient) UpdateConversation(ctx context.Context, conversationID string, req WireUpdateConversationRequest) (WireConversation, error) {
	var out WireConversationResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID)
	_, _, _, err := c.doJSON(ctx, http.MethodPatch, path, nil, req, true, "", &out)
	return out.Conversation, err
}

// 12. POST /v1/conversations/{id}/members
type WireAddMembersRequest struct {
	MemberIDs []string `json:"member_ids"`
	AsBotID   *string  `json:"as_bot_id,omitempty"`
}

type WireAddMembersResponse struct {
	Conversation   WireConversation `json:"conversation"`
	AddedMemberIDs []string         `json:"added_member_ids"`
}

func (c *CompanyClient) AddConversationMembers(ctx context.Context, conversationID string, req WireAddMembersRequest, idempotencyKey string) (WireAddMembersResponse, bool, error) {
	var out WireAddMembersResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/members"
	_, replayed, _, err := c.doJSON(ctx, http.MethodPost, path, nil, req, true, idempotencyKey, &out)
	if out.AddedMemberIDs == nil {
		out.AddedMemberIDs = []string{}
	}
	return out, replayed, err
}

// 13. DELETE /v1/conversations/{id}/members/{memberId}
type WireRemoveMemberResponse struct {
	Conversation    WireConversation `json:"conversation"`
	RemovedMemberID string           `json:"removed_member_id"`
}

func (c *CompanyClient) RemoveConversationMember(ctx context.Context, conversationID, memberID string, asBotID *string) (WireRemoveMemberResponse, error) {
	var out WireRemoveMemberResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/members/" + url.PathEscape(memberID)
	q := url.Values{}
	if asBotID != nil && strings.TrimSpace(*asBotID) != "" {
		q.Set("as_bot_id", strings.TrimSpace(*asBotID))
	}
	_, _, _, err := c.doJSON(ctx, http.MethodDelete, path, q, nil, true, "", &out)
	return out, err
}

// 14. GET /v1/conversations/{id}/messages
type WireListMessagesOptions struct {
	RootID   string
	BeforeID string
	AfterID  string
	Limit    int
}

type WireListMessagesResponse struct {
	Messages []WireMessage `json:"messages"`
	HasMore  bool          `json:"has_more"`
}

func (c *CompanyClient) ListMessages(ctx context.Context, conversationID string, opts WireListMessagesOptions) (WireListMessagesResponse, error) {
	q := url.Values{}
	if opts.RootID != "" {
		q.Set("root_id", opts.RootID)
	}
	if opts.BeforeID != "" {
		q.Set("before_id", opts.BeforeID)
	}
	if opts.AfterID != "" {
		q.Set("after_id", opts.AfterID)
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	var out WireListMessagesResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/messages"
	_, _, _, err := c.doJSON(ctx, http.MethodGet, path, q, nil, true, "", &out)
	if out.Messages == nil {
		out.Messages = []WireMessage{}
	}
	return out, err
}

// 15. POST /v1/conversations/{id}/messages
type WireSendMessageRequest struct {
	ClientMsgID string   `json:"client_msg_id"`
	Body        string   `json:"body"`
	RootID      *string  `json:"root_id,omitempty"`
	Mentions    []string `json:"mentions,omitempty"`
	AsBotID     *string  `json:"as_bot_id,omitempty"`
}

type WireSendMessageResponse struct {
	Message WireMessage `json:"message"`
}

// SendMessage sends a message idempotently via client_msg_id and enforces strict PR #14
// acknowledgement integrity: non-empty canonical message ID and exact match of
// conversation_id, sender_device_id, sender_member_id, and client_msg_id against
// the immutable signing snapshot (P1-8).
func (c *CompanyClient) SendMessage(ctx context.Context, conversationID string, req WireSendMessageRequest) (WireMessage, bool, error) {
	var out WireSendMessageResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/messages"
	status, _, snap, err := c.doJSON(ctx, http.MethodPost, path, nil, req, true, "", &out)
	if err != nil {
		return WireMessage{}, false, err
	}

	if snap == nil {
		return WireMessage{}, false, errors.New("im: missing signing snapshot for send ack verification")
	}
	expectedSender := snap.memberID
	if req.AsBotID != nil && strings.TrimSpace(*req.AsBotID) != "" {
		expectedSender = strings.TrimSpace(*req.AsBotID)
	}
	if strings.TrimSpace(out.Message.ID) == "" || !ValidateEntityID(out.Message.ID) {
		return WireMessage{}, false, fmt.Errorf("im: malformed send ack: missing or invalid message id %q", out.Message.ID)
	}
	if out.Message.ConversationID != conversationID {
		return WireMessage{}, false, fmt.Errorf("im: send ack conversation_id mismatch: got %q want %q", out.Message.ConversationID, conversationID)
	}
	if out.Message.ClientMsgID != req.ClientMsgID {
		return WireMessage{}, false, fmt.Errorf("im: send ack client_msg_id mismatch: got %q want %q", out.Message.ClientMsgID, req.ClientMsgID)
	}
	if strings.TrimSpace(out.Message.SenderDeviceID) == "" || out.Message.SenderDeviceID != snap.deviceID {
		return WireMessage{}, false, fmt.Errorf("im: send ack sender_device_id mismatch: got %q want %q", out.Message.SenderDeviceID, snap.deviceID)
	}
	if expectedSender == "" || strings.TrimSpace(out.Message.SenderMemberID) == "" || out.Message.SenderMemberID != expectedSender {
		return WireMessage{}, false, fmt.Errorf("im: send ack sender_member_id mismatch: got %q want %q", out.Message.SenderMemberID, expectedSender)
	}
	created := status == http.StatusCreated
	return out.Message, created, nil
}

// POST /v1/conversations/{id}/messages/import
type WireImportMessageItem struct {
	ClientMsgID string   `json:"client_msg_id"`
	Body        string   `json:"body"`
	RootID      *string  `json:"root_id,omitempty"`
	Mentions    []string `json:"mentions,omitempty"`
	AsBotID     *string  `json:"as_bot_id,omitempty"`
	CreatedAt   string   `json:"created_at"`
}

type WireImportMessagesRequest struct {
	Items []WireImportMessageItem `json:"items"`
}

type WireImportMessageResult struct {
	ClientMsgID string `json:"client_msg_id"`
	MessageID   string `json:"message_id"`
	Status      string `json:"status"`
}

type WireImportMessagesResponse struct {
	Results []WireImportMessageResult `json:"results"`
}

// ImportMessages idempotently imports up to 100 historical messages preserving created_at.
// Returns ErrImportUnsupported when the server responds with HTTP 404.
func (c *CompanyClient) ImportMessages(ctx context.Context, remoteConvID string, items []WireImportMessageItem) ([]WireImportMessageResult, error) {
	if len(items) == 0 {
		return []WireImportMessageResult{}, nil
	}
	if len(items) > MaxImportMessagesBatch {
		return nil, fmt.Errorf("im: import batch size %d exceeds max %d", len(items), MaxImportMessagesBatch)
	}
	var out WireImportMessagesResponse
	path := "/v1/conversations/" + url.PathEscape(remoteConvID) + "/messages/import"
	status, _, _, err := c.doJSON(ctx, http.MethodPost, path, nil, WireImportMessagesRequest{Items: items}, true, "", &out)
	if err != nil {
		if status == http.StatusNotFound {
			return nil, fmt.Errorf("%w: %v", ErrImportUnsupported, err)
		}
		if se, ok := AsServerError(err); ok && se.Status == http.StatusNotFound {
			return nil, fmt.Errorf("%w: %v", ErrImportUnsupported, err)
		}
		return nil, err
	}
	if out.Results == nil {
		out.Results = []WireImportMessageResult{}
	}
	return out.Results, nil
}

// 16. POST /v1/conversations/{id}/read
type WireMarkReadRequest struct {
	LastReadMessageID string  `json:"last_read_message_id"`
	AsBotID           *string `json:"as_bot_id,omitempty"`
}

type WireMarkReadResponse struct {
	ReadCursor WireReadCursor `json:"read_cursor"`
}

func (c *CompanyClient) MarkRead(ctx context.Context, conversationID string, req WireMarkReadRequest) (WireReadCursor, error) {
	var out WireMarkReadResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/read"
	_, _, _, err := c.doJSON(ctx, http.MethodPost, path, nil, req, true, "", &out)
	return out.ReadCursor, err
}

type WireToggleReactionRequest struct {
	Emoji   string  `json:"emoji"`
	On      bool    `json:"on"`
	AsBotID *string `json:"as_bot_id,omitempty"`
}

type WireToggleReactionResponse struct {
	Reactions []Reaction `json:"reactions"`
}

func (c *CompanyClient) ToggleReaction(ctx context.Context, conversationID, messageID string, req WireToggleReactionRequest) ([]Reaction, error) {
	var out WireToggleReactionResponse
	path := "/v1/conversations/" + url.PathEscape(conversationID) + "/messages/" + url.PathEscape(messageID) + "/reactions"
	_, _, _, err := c.doJSON(ctx, http.MethodPut, path, nil, req, true, "", &out)
	if out.Reactions == nil {
		out.Reactions = []Reaction{}
	}
	return out.Reactions, err
}

// GET /v1/events
type WireListEventsResponse struct {
	Events    []WireEvent `json:"events"`
	NextSeq   uint64      `json:"next_seq"`
	LatestSeq uint64      `json:"latest_seq"`
	HasMore   bool        `json:"has_more"`
}

func (c *CompanyClient) ListEvents(ctx context.Context, afterSeq uint64, limit int) (WireListEventsResponse, error) {
	q := url.Values{}
	q.Set("after_seq", strconv.FormatUint(afterSeq, 10))
	if limit > 0 {
		if limit > MaxEventsPageLimit {
			limit = MaxEventsPageLimit
		}
		q.Set("limit", strconv.Itoa(limit))
	}
	var out WireListEventsResponse
	_, _, _, err := c.doJSON(ctx, http.MethodGet, "/v1/events", q, nil, true, "", &out)
	if out.Events == nil {
		out.Events = []WireEvent{}
	}
	return out, err
}

// BuildWSRequest builds and signs an authenticated HTTP request descriptor for GET /v1/ws
// using an immutable credential snapshot (race-safe with concurrent ClearCredentials; P1-5).
func (c *CompanyClient) BuildWSRequest(afterSeq uint64) (wsURL string, headers http.Header, err error) {
	return c.BuildWSRequestWithContext(context.Background(), afterSeq)
}

// BuildWSRequestWithContext builds and signs a /v1/ws upgrade request bound to any expected enrollment in ctx.
func (c *CompanyClient) BuildWSRequestWithContext(ctx context.Context, afterSeq uint64) (wsURL string, headers http.Header, err error) {
	snap, base, offset, err := c.captureSigningState(ctx)
	if err != nil {
		return "", nil, err
	}

	u, err := url.Parse(base)
	if err != nil {
		return "", nil, err
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", nil, fmt.Errorf("im: unsupported scheme %q for ws", u.Scheme)
	}
	u.Path = "/v1/ws"
	q := url.Values{}
	q.Set("after_seq", strconv.FormatUint(afterSeq, 10))
	u.RawQuery = q.Encode()

	req, err := http.NewRequest(http.MethodGet, u.String(), nil)
	if err != nil {
		return "", nil, err
	}
	if err := SignRequest(req, snap.deviceID, snap.privKey, nil, c.nowFn().UTC().Add(offset)); err != nil {
		return "", nil, err
	}
	return u.String(), req.Header, nil
}
