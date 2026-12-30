package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
)

const maxAttachmentDownloadBytes = 50 << 20 // 50 MiB

// SlackChannel describes a Slack channel returned by conversations.list / conversations.create.
type SlackChannel struct {
	Topic struct {
		Value *string `json:"value"`
	} `json:"topic"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	IsPrivate bool   `json:"is_private"`
	Archived  bool   `json:"is_archived"`
	IsMPIM    bool   `json:"is_mpim"`
	IsMember  bool   `json:"is_member"`
}

// PostMessageRequest describes a chat.postMessage payload.
type PostMessageRequest struct {
	Channel        string
	Text           string
	Blocks         []MarkdownBlock
	ThreadTS       string
	ReplyBroadcast bool
	Username       string
	IconURL        string
	IconEmoji      string
	UseUserToken   bool
	// Key marks a bot's message as message metadata, so that an attempt with an
	// unknown result can be recognized in the channel later.
	Key string
}

// outboundMetadataType is the event type of that metadata.
const outboundMetadataType = "gian_message"

// SlackMessageMetadata is the metadata of a Slack message.
type SlackMessageMetadata struct {
	EventType    string `json:"event_type"`
	EventPayload struct {
		Key string `json:"key"`
	} `json:"event_payload"`
}

// UpdateMessageRequest describes a chat.update payload.
type UpdateMessageRequest struct {
	Channel      string
	TS           string
	Text         string
	Blocks       []MarkdownBlock
	UseUserToken bool
}

// DeleteMessageRequest describes a chat.delete payload.
type DeleteMessageRequest struct {
	Channel      string
	TS           string
	UseUserToken bool
}

// SlackAPIError represents an ok=false response from Slack Web API.
type SlackAPIError struct {
	Method     string
	Code       string
	RetryAfter time.Duration
}

func (e *SlackAPIError) Error() string {
	return fmt.Sprintf("slack api %s failed: %s", e.Method, SanitizeString(e.Code))
}

// SlackClient wraps Slack Web API + Socket Mode connection bootstrap.
type SlackClient struct {
	apiBase   string
	botToken  string
	appToken  string
	userToken string
	http      *http.Client
}

func newSlackHTTPClient() *http.Client {
	return &http.Client{Timeout: 30 * time.Second, Transport: systemproxy.NewTransport()}
}

// NewSlackClient creates a Slack Web API client.
func NewSlackClient(apiBase, botToken, appToken, userToken string, httpClient *http.Client) *SlackClient {
	apiBase = strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if apiBase == "" {
		apiBase = DefaultSlackAPIBaseURL
	}
	if httpClient == nil {
		httpClient = newSlackHTTPClient()
	}
	return &SlackClient{
		apiBase:   apiBase,
		botToken:  strings.TrimSpace(botToken),
		appToken:  strings.TrimSpace(appToken),
		userToken: strings.TrimSpace(userToken),
		http:      httpClient,
	}
}

func (c *SlackClient) HasBotToken() bool {
	return c != nil && c.botToken != ""
}

func (c *SlackClient) HasAppToken() bool {
	return c != nil && c.appToken != ""
}

func (c *SlackClient) HasUserToken() bool {
	return c != nil && c.userToken != ""
}

func (c *SlackClient) tokenFor(useUser bool) string {
	if c == nil {
		return ""
	}
	if useUser && c.userToken != "" {
		return c.userToken
	}
	return c.botToken
}

func (c *SlackClient) callJSON(ctx context.Context, method, token string, reqBody any, respOut any) error {
	if c == nil {
		return errors.New("slack client not configured")
	}
	if strings.TrimSpace(token) == "" {
		return fmt.Errorf("slack token missing for %s", method)
	}
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.apiBase+"/"+method, bodyReader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}
	return c.doSlackAPI(req, method, respOut)
}

func (c *SlackClient) callForm(ctx context.Context, method, token string, form url.Values, respOut any) error {
	if c == nil {
		return errors.New("slack client not configured")
	}
	if strings.TrimSpace(token) == "" {
		return fmt.Errorf("slack token missing for %s", method)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.apiBase+"/"+method, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return c.doSlackAPI(req, method, respOut)
}

func (c *SlackClient) callGet(ctx context.Context, method, token string, q url.Values, respOut any) error {
	if c == nil {
		return errors.New("slack client not configured")
	}
	if strings.TrimSpace(token) == "" {
		return fmt.Errorf("slack token missing for %s", method)
	}
	endpoint := c.apiBase + "/" + method
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	return c.doSlackAPI(req, method, respOut)
}

func (c *SlackClient) doSlackAPI(req *http.Request, method string, respOut any) error {
	// Without complete headers Slack can't have acted on the request. A
	// transport that doesn't report its steps counts as having sent it.
	var traced, written atomic.Bool
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		GetConn:      func(string) { traced.Store(true) },
		WroteHeaders: func() { written.Store(true) },
	}))
	// A 307/308 can otherwise forward the single-use refresh form to another origin.
	client := *c.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		return &SlackRequestError{Method: method, Sent: written.Load() || !traced.Load(),
			message: fmt.Sprintf("slack api %s transport error: %s", method, SanitizeError(err))}
	}
	defer resp.Body.Close()

	retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return &SlackRequestError{Method: method, Status: resp.StatusCode, RetryAfter: retryAfter, Sent: true,
			message: fmt.Sprintf("slack api %s read error: %s", method, SanitizeError(err))}
	}
	if resp.StatusCode != http.StatusOK {
		return &SlackRequestError{Method: method, Status: resp.StatusCode, RetryAfter: retryAfter, Sent: true,
			message: fmt.Sprintf("slack api %s HTTP %d", method, resp.StatusCode)}
	}
	var env struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return &SlackRequestError{Method: method, Status: resp.StatusCode, Sent: true,
			message: fmt.Sprintf("slack api %s decode error: %v", method, err)}
	}
	if !env.OK {
		return &SlackAPIError{Method: method, Code: env.Error, RetryAfter: retryAfter}
	}
	if respOut != nil {
		if err := json.Unmarshal(raw, respOut); err != nil {
			return &SlackRequestError{Method: method, Status: resp.StatusCode, Sent: true,
				message: fmt.Sprintf("slack api %s payload decode error: %v", method, err)}
		}
		if auth, ok := respOut.(*SlackAuthTest); ok {
			auth.scopes = resp.Header.Get("X-OAuth-Scopes")
		}
	}
	return nil
}

// SlackAuthTest describes the response from Slack's auth.test Web API.
type SlackAuthTest struct {
	scopes string // The granted scopes header is for local verification only.
	URL    string `json:"url"`
	Team   string `json:"team"`
	User   string `json:"user"`
	TeamID string `json:"team_id"`
	UserID string `json:"user_id"`
	BotID  string `json:"bot_id"`
}

// AuthTest calls auth.test using the bot token to resolve the bot's user_id and bot_id.
func (c *SlackClient) AuthTest(ctx context.Context) (SlackAuthTest, error) {
	if !c.HasBotToken() {
		return SlackAuthTest{}, errors.New("slack bot token is required for auth.test")
	}
	var out SlackAuthTest
	if err := c.callJSON(ctx, "auth.test", c.botToken, nil, &out); err != nil {
		return SlackAuthTest{}, err
	}
	return out, nil
}

// UserAuthTest calls auth.test using the optional user token (xoxp-...) to verify owner-token posting.
func (c *SlackClient) UserAuthTest(ctx context.Context) (SlackAuthTest, error) {
	if !c.HasUserToken() {
		return SlackAuthTest{}, errors.New("slack user token is required for auth.test")
	}
	var out SlackAuthTest
	if err := c.callJSON(ctx, "auth.test", c.userToken, nil, &out); err != nil {
		return SlackAuthTest{}, err
	}
	return out, nil
}

// OpenDMConversation opens or retrieves the native 1:1 DM channel (D...) between this bot and userID.
func (c *SlackClient) OpenDMConversation(ctx context.Context, userID string) (string, error) {
	if !c.HasBotToken() {
		return "", errors.New("slack bot token is required for conversations.open")
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return "", errors.New("userID is required for conversations.open")
	}
	var out struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	if err := c.callJSON(ctx, "conversations.open", c.botToken, map[string]any{
		"users": userID,
	}, &out); err != nil {
		return "", err
	}
	id := strings.TrimSpace(out.Channel.ID)
	if id == "" {
		return "", errors.New("slack conversations.open returned empty channel id")
	}
	return id, nil
}

// OpenSocketModeConnection calls apps.connections.open with the app-level token and returns the WSS URL.
func (c *SlackClient) OpenSocketModeConnection(ctx context.Context) (string, error) {
	if !c.HasAppToken() {
		return "", errors.New("slack app token is required for Socket Mode")
	}
	var out struct {
		URL string `json:"url"`
	}
	if err := c.callJSON(ctx, "apps.connections.open", c.appToken, nil, &out); err != nil {
		return "", err
	}
	if strings.TrimSpace(out.URL) == "" {
		return "", errors.New("slack apps.connections.open returned empty url")
	}
	return out.URL, nil
}

// ListConversations lists accessible public and private Slack channels with cursor pagination.
func (c *SlackClient) ListConversations(ctx context.Context) ([]SlackChannel, error) {
	if !c.HasBotToken() {
		return nil, errors.New("slack bot token is required for conversations.list")
	}
	return c.listChannels(ctx, "conversations.list")
}
func (c *SlackClient) listChannels(ctx context.Context, method string) ([]SlackChannel, error) {
	var all []SlackChannel
	cursor := ""
	for {
		q := url.Values{
			"types":            {"public_channel,private_channel"},
			"exclude_archived": {"true"},
			"limit":            {"200"},
		}
		if method == "users.conversations" {
			q.Set("exclude_archived", "false")
		}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var out struct {
			Channels         []SlackChannel `json:"channels"`
			ResponseMetadata struct {
				NextCursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.callGet(ctx, method, c.botToken, q, &out); err != nil {
			return nil, err
		}
		if out.Channels == nil && out.ResponseMetadata.NextCursor == "" {
			return nil, errors.New("incomplete Slack channel listing")
		}
		all = append(all, out.Channels...)
		cursor = strings.TrimSpace(out.ResponseMetadata.NextCursor)
		if cursor == "" {
			break
		}
	}
	return all, nil
}

// CreateConversation creates a public or private Slack channel.
func (c *SlackClient) CreateConversation(ctx context.Context, name string, isPrivate bool) (SlackChannel, error) {
	if !c.HasBotToken() {
		return SlackChannel{}, errors.New("slack bot token is required for conversations.create")
	}
	var out struct {
		Channel SlackChannel `json:"channel"`
	}
	err := c.callJSON(ctx, "conversations.create", c.botToken, map[string]any{
		"name":       name,
		"is_private": isPrivate,
	}, &out)
	if err != nil {
		return SlackChannel{}, err
	}
	return out.Channel, nil
}

// InviteToConversation invites a Slack user into a channel, ignoring already_in_channel.
func (c *SlackClient) InviteToConversation(ctx context.Context, channelID, userID string) error {
	if !c.HasBotToken() {
		return errors.New("slack bot token is required for conversations.invite")
	}
	err := c.callJSON(ctx, "conversations.invite", c.botToken, map[string]any{
		"channel": channelID,
		"users":   userID,
	}, nil)
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) && (apiErr.Code == "already_in_channel" || apiErr.Code == "cant_invite_self") {
		return nil
	}
	return err
}

// PostMessage calls chat.postMessage and returns the created Slack message ts and token kind used.
// It sends both Block Kit markdown blocks and a mrkdwn-formatted text fallback, automatically
// retrying once without blocks if Slack rejects the blocks payload.
func (c *SlackClient) PostMessage(ctx context.Context, req PostMessageRequest) (string, string, error) {
	useUser := req.UseUserToken && c.HasUserToken()
	tokenKind := TokenKindBot
	if useUser {
		tokenKind = TokenKindUser
	}

	mrkdwnText := MarkdownToSlackMrkdwn(req.Text)
	blocks := req.Blocks
	// Native mentions need Slack mrkdwn rather than a Markdown block.
	if len(blocks) == 0 && strings.TrimSpace(req.Text) != "" && !reSlackUserMention.MatchString(req.Text) {
		blocks = BuildSlackMarkdownBlocks(req.Text)
	}

	payload := map[string]any{
		"channel": req.Channel,
		"text":    mrkdwnText,
	}
	if len(blocks) > 0 {
		payload["blocks"] = blocks
	}
	if req.ThreadTS != "" {
		payload["thread_ts"] = req.ThreadTS
		if req.ReplyBroadcast {
			payload["reply_broadcast"] = true
		}
	}
	if !useUser {
		if req.Username != "" {
			payload["username"] = req.Username
		}
		if req.IconURL != "" {
			payload["icon_url"] = req.IconURL
		} else if req.IconEmoji != "" {
			payload["icon_emoji"] = req.IconEmoji
		}
		if req.Key != "" {
			payload["metadata"] = map[string]any{
				"event_type":    outboundMetadataType,
				"event_payload": map[string]string{"key": req.Key},
			}
		}
	}

	var out struct {
		TS string `json:"ts"`
	}
	err := c.callJSON(ctx, "chat.postMessage", c.tokenFor(useUser), payload, &out)
	if payload["metadata"] != nil && isMetadataError(err) {
		delete(payload, "metadata")
		err = c.callJSON(ctx, "chat.postMessage", c.tokenFor(useUser), payload, &out)
	}
	if err != nil && len(blocks) > 0 && shouldFallbackWithoutBlocks(err, useUser) {
		delete(payload, "blocks")
		out.TS = ""
		err = c.callJSON(ctx, "chat.postMessage", c.tokenFor(useUser), payload, &out)
	}
	if err != nil {
		return "", tokenKind, err
	}
	if out.TS == "" {
		return "", tokenKind, &SlackRequestError{Method: "chat.postMessage", Status: http.StatusOK, Sent: true,
			message: "slack chat.postMessage returned empty ts"}
	}
	return out.TS, tokenKind, nil
}

func isMetadataError(err error) bool {
	var apiErr *SlackAPIError
	return errors.As(err, &apiErr) && strings.Contains(apiErr.Code, "metadata")
}

// UpdateMessage calls chat.update with both Block Kit markdown blocks and a mrkdwn fallback,
// automatically retrying once without blocks if Slack rejects the blocks payload.
func (c *SlackClient) UpdateMessage(ctx context.Context, req UpdateMessageRequest) error {
	useUser := req.UseUserToken && c.HasUserToken()
	mrkdwnText := MarkdownToSlackMrkdwn(req.Text)
	blocks := req.Blocks
	if len(blocks) == 0 && strings.TrimSpace(req.Text) != "" && !reSlackUserMention.MatchString(req.Text) {
		blocks = BuildSlackMarkdownBlocks(req.Text)
	}

	payload := map[string]any{
		"channel": req.Channel,
		"ts":      req.TS,
		"text":    mrkdwnText,
	}
	if len(blocks) > 0 {
		payload["blocks"] = blocks
	}
	err := c.callJSON(ctx, "chat.update", c.tokenFor(useUser), payload, nil)
	if err != nil && len(blocks) > 0 && shouldFallbackWithoutBlocks(err, useUser) {
		delete(payload, "blocks")
		err = c.callJSON(ctx, "chat.update", c.tokenFor(useUser), payload, nil)
	}
	return err
}

func shouldFallbackWithoutBlocks(err error, useUser bool) bool {
	var apiErr *SlackAPIError
	if !errors.As(err, &apiErr) {
		return false
	}
	switch apiErr.Code {
	case "invalid_blocks", "invalid_blocks_format", "msg_too_long":
		return true
	}
	if strings.Contains(apiErr.Code, "block") {
		return true
	}
	if useUser && (apiErr.Code == "invalid_arguments" || apiErr.Code == "not_allowed_token_type") {
		return true
	}
	return false
}

// DeleteMessage calls chat.delete, ignoring message_not_found.
func (c *SlackClient) DeleteMessage(ctx context.Context, req DeleteMessageRequest) error {
	useUser := req.UseUserToken && c.HasUserToken()
	err := c.callJSON(ctx, "chat.delete", c.tokenFor(useUser), map[string]any{
		"channel": req.Channel,
		"ts":      req.TS,
	}, nil)
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) && apiErr.Code == "message_not_found" {
		return nil
	}
	return err
}

// AddReaction calls reactions.add, ignoring already_reacted.
func (c *SlackClient) AddReaction(ctx context.Context, channel, ts, name string, useUserToken bool) error {
	useUser := useUserToken && c.HasUserToken()
	err := c.callJSON(ctx, "reactions.add", c.tokenFor(useUser), map[string]any{
		"channel":   channel,
		"timestamp": ts,
		"name":      name,
	}, nil)
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) && apiErr.Code == "already_reacted" {
		return nil
	}
	return err
}

// RemoveReaction calls reactions.remove, ignoring no_reaction.
func (c *SlackClient) RemoveReaction(ctx context.Context, channel, ts, name string, useUserToken bool) error {
	useUser := useUserToken && c.HasUserToken()
	err := c.callJSON(ctx, "reactions.remove", c.tokenFor(useUser), map[string]any{
		"channel":   channel,
		"timestamp": ts,
		"name":      name,
	}, nil)
	var apiErr *SlackAPIError
	if errors.As(err, &apiErr) && apiErr.Code == "no_reaction" {
		return nil
	}
	return err
}

// ExternalUploadFile describes a single file payload for Slack's external upload v2 API.
type ExternalUploadFile struct {
	Filename string
	Data     []byte
}

// UploadFile uploads a file to Slack via Slack's v2 external upload flow.
func (c *SlackClient) UploadFile(ctx context.Context, channelID, threadTS, filename string, data []byte) (string, error) {
	if !c.HasBotToken() {
		return "", errors.New("slack bot token is required for file upload")
	}
	return c.uploadFile(ctx, c.botToken, channelID, threadTS, filename, data, nil)
}

func (c *SlackClient) uploadFile(ctx context.Context, token, channelID, threadTS, filename string, data []byte, beforeShare func([]string) error) (string, error) {
	ids, _, err := c.uploadFiles(ctx, token, channelID, threadTS, "", []ExternalUploadFile{{Filename: filename, Data: data}}, beforeShare)
	if err != nil || len(ids) == 0 {
		return "", err
	}
	return ids[0], nil
}

// uploadFiles uploads one or more files via Slack's external upload v2 flow and completes
// them in a single files.completeUploadExternal call, optionally attaching initialComment
// so text and files arrive as one Slack message. It returns the uploaded file IDs and the
// resulting Slack message ts when Slack populates shares synchronously.
// Nothing is visible in Slack until the last call; beforeShare runs right before it.
func (c *SlackClient) uploadFiles(ctx context.Context, token, channelID, threadTS, initialComment string, files []ExternalUploadFile, beforeShare func(fileIDs []string) error) ([]string, string, error) {
	if len(files) == 0 {
		return nil, "", errors.New("no files provided for upload")
	}
	completeFiles := make([]map[string]string, 0, len(files))
	fileIDs := make([]string, 0, len(files))
	for _, f := range files {
		filename := sanitizeUploadFilename(f.Filename)
		form := url.Values{
			"filename": {filename},
			"length":   {strconv.Itoa(len(f.Data))},
		}
		var urlResp struct {
			UploadURL string `json:"upload_url"`
			FileID    string `json:"file_id"`
		}
		if err := c.callForm(ctx, "files.getUploadURLExternal", token, form, &urlResp); err != nil {
			return nil, "", notShown(err)
		}
		if urlResp.UploadURL == "" || urlResp.FileID == "" {
			return nil, "", errors.New("slack files.getUploadURLExternal returned empty upload_url or file_id")
		}
		if err := c.postUpload(ctx, urlResp.UploadURL, f.Data); err != nil {
			return nil, "", notShown(err)
		}
		completeFiles = append(completeFiles, map[string]string{
			"id":    urlResp.FileID,
			"title": filename,
		})
		fileIDs = append(fileIDs, urlResp.FileID)
	}

	completeBody := map[string]any{
		"files":      completeFiles,
		"channel_id": channelID,
	}
	if threadTS != "" {
		completeBody["thread_ts"] = threadTS
	}
	if strings.TrimSpace(initialComment) != "" {
		completeBody["initial_comment"] = initialComment
	}
	var completeResp struct {
		Files []struct {
			ID     string `json:"id"`
			Shares struct {
				Public map[string][]struct {
					TS string `json:"ts"`
				} `json:"public"`
				Private map[string][]struct {
					TS string `json:"ts"`
				} `json:"private"`
			} `json:"shares"`
		} `json:"files"`
	}
	if beforeShare != nil {
		if err := beforeShare(fileIDs); err != nil {
			return nil, "", notShown(err)
		}
	}
	if err := c.callJSON(ctx, "files.completeUploadExternal", token, completeBody, &completeResp); err != nil {
		return nil, "", err
	}
	shareTS := ""
	for _, rf := range completeResp.Files {
		if entries := rf.Shares.Private[channelID]; len(entries) > 0 && strings.TrimSpace(entries[0].TS) != "" {
			shareTS = strings.TrimSpace(entries[0].TS)
			break
		}
		if entries := rf.Shares.Public[channelID]; len(entries) > 0 && strings.TrimSpace(entries[0].TS) != "" {
			shareTS = strings.TrimSpace(entries[0].TS)
			break
		}
	}
	return fileIDs, shareTS, nil
}

func sanitizeUploadFilename(filename string) string {
	filename = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		return r
	}, strings.TrimSpace(filename))
	if filename == "" {
		return "attachment"
	}
	return filename
}

// Replay only the raw bytes, never the allocation or the final share.
func (c *SlackClient) postUpload(ctx context.Context, endpoint string, data []byte) error {
	const maxRetries = 3
	client := *c.http
	for attempt := 0; ; attempt++ {
		retry, err := uploadAttempt(ctx, &client, endpoint, data)
		if !retry || attempt == maxRetries {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond << attempt):
		}
		if attempt == 0 {
			// Keep proxy and TLS settings, but retry on fresh HTTP/1.1 connections.
			if client.Transport == nil {
				client.Transport = http.DefaultTransport
			}
			if base, ok := client.Transport.(*http.Transport); ok {
				fallback := base.Clone()
				fallback.Protocols = new(http.Protocols)
				fallback.Protocols.SetHTTP1(true)
				if fallback.TLSClientConfig != nil {
					fallback.TLSClientConfig.NextProtos = []string{"http/1.1"}
				}
				fallback.DisableKeepAlives = true
				client.Transport = fallback
			}
		}
	}
}

func uploadAttempt(ctx context.Context, client *http.Client, endpoint string, data []byte) (retry bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		return false, errors.New("invalid Slack upload URL")
	}
	req.ContentLength = int64(len(data))
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := client.Do(req)
	if err == nil {
		defer resp.Body.Close()
		_, err = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		if resp.StatusCode != http.StatusOK {
			return resp.StatusCode >= 500 && resp.StatusCode < 600, &SlackRequestError{Method: "upload", Status: resp.StatusCode,
				RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), time.Now()), Sent: true,
				message: fmt.Sprintf("slack external file upload HTTP %d", resp.StatusCode)}
		}
		if err == nil {
			return false, nil
		}
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	// The signed upload URL must not appear in logs.
	var op *url.Error
	if errors.As(err, &op) {
		err = op.Err
	}
	retry = errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE)
	return retry, &SlackRequestError{Method: "upload", Sent: true,
		message: fmt.Sprintf("slack external file upload failed: %s", SanitizeError(err))}
}

// DownloadFile downloads a private Slack file using the bot token.
func (c *SlackClient) DownloadFile(ctx context.Context, fileURL string) ([]byte, error) {
	if !c.HasBotToken() {
		return nil, errors.New("slack bot token is required for file download")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fileURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.botToken)

	apiParsed, _ := url.Parse(c.apiBase)
	dlClient := *c.http
	dlClient.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		host := strings.ToLower(r.URL.Hostname())
		if host == "files.slack.com" || strings.HasSuffix(host, ".slack.com") || (apiParsed != nil && strings.EqualFold(host, apiParsed.Hostname())) {
			r.Header.Set("Authorization", "Bearer "+c.botToken)
		}
		return nil
	}

	resp, err := dlClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("download slack file: %s", SanitizeError(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download slack file HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxAttachmentDownloadBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxAttachmentDownloadBytes {
		return nil, fmt.Errorf("slack file exceeds %d bytes limit", maxAttachmentDownloadBytes)
	}
	return data, nil
}
