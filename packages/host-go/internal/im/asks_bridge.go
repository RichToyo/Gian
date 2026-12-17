package im

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type RemoteAskOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Style string `json:"style,omitempty"`
}

type RemoteAsk struct {
	ID               string            `json:"id"`
	ConversationID   string            `json:"conversation_id"`
	MessageID        string            `json:"message_id"`
	RecipientID      string            `json:"recipient_id"`
	SourceMemberID   string            `json:"source_member_id"`
	SourceHostLabel  *string           `json:"source_host_label"`
	Question         string            `json:"question"`
	Description      *string           `json:"description"`
	Options          []RemoteAskOption `json:"options"`
	AllowText        bool              `json:"allow_text"`
	RequiredText     bool              `json:"required_text"`
	Status           string            `json:"status"`
	SelectedOptionID *string           `json:"selected_option_id"`
	AnswerText       *string           `json:"answer_text"`
	AnsweredBy       *string           `json:"answered_by"`
	AnsweredAt       *string           `json:"answered_at"`
	ExpiresAt        string            `json:"expires_at"`
}

type PublishRemoteAsk struct {
	AskID          string            `json:"ask_id"`
	RecipientID    string            `json:"recipient_id"`
	SourceMemberID string            `json:"source_member_id"`
	Question       string            `json:"question"`
	Description    *string           `json:"description"`
	Options        []RemoteAskOption `json:"options"`
	AllowText      bool              `json:"allow_text"`
	RequiredText   bool              `json:"required_text"`
	ExpiresAt      string            `json:"expires_at"`
}

type AnswerAskFunc func(ctx context.Context, botID, askID, answer, optionID string) error

type AsksBridgeOptions struct {
	Client            *CompanyClient
	AnswerAsk         AnswerAskFunc
	IsAlreadyAnswered func(error) bool
	BotID             string
	Logger            *slog.Logger
}

type AsksBridge struct {
	client            *CompanyClient
	answerAsk         AnswerAskFunc
	isAlreadyAnswered func(error) bool
	botID             string
	logger            *slog.Logger
	pollMu            sync.Mutex
}

func NewAsksBridge(opts AsksBridgeOptions) *AsksBridge {
	return &AsksBridge{client: opts.Client, answerAsk: opts.AnswerAsk, isAlreadyAnswered: opts.IsAlreadyAnswered,
		botID: strings.TrimSpace(opts.BotID), logger: opts.Logger}
}

func (b *AsksBridge) configured() bool {
	if b == nil || b.client == nil || b.client.BaseURL() == "" {
		return false
	}
	_, _, ready := b.client.Credentials()
	return ready
}

func (b *AsksBridge) PublishAsk(ctx context.Context, ask PublishRemoteAsk) error {
	if !b.configured() {
		if b != nil && b.logger != nil {
			b.logger.Info("remote IM ask publish skipped: remote IM is not configured", "ask_id", ask.AskID)
		}
		return nil
	}
	var out struct {
		Ask RemoteAsk `json:"ask"`
	}
	_, _, _, err := b.client.doJSON(ctx, http.MethodPost, "/v1/asks", nil, ask, true, ask.AskID, &out)
	return err
}

func (b *AsksBridge) PollAndAckPending(ctx context.Context) error {
	if !b.configured() || b.answerAsk == nil {
		return nil
	}
	b.pollMu.Lock()
	defer b.pollMu.Unlock()
	var pending struct {
		Asks []RemoteAsk `json:"asks"`
	}
	_, _, _, err := b.client.doJSON(ctx, http.MethodGet, "/v1/asks/pending", nil, nil, true, "", &pending)
	if err != nil {
		return err
	}
	for _, ask := range pending.Asks {
		answer, optionID := "", ""
		if ask.SelectedOptionID != nil {
			optionID = *ask.SelectedOptionID
		}
		if ask.AnswerText != nil {
			answer = *ask.AnswerText
		}
		err := b.answerAsk(ctx, b.botID, ask.ID, answer, optionID)
		if err != nil && (b.isAlreadyAnswered == nil || !b.isAlreadyAnswered(err)) {
			return err
		}
		ack := AckRemoteAsk{Status: "answered", SelectedOptionID: ask.SelectedOptionID, AnswerText: ask.AnswerText, AnsweredBy: ask.AnsweredBy, AnsweredAt: ask.AnsweredAt}
		if err := b.AckAsk(ctx, ask.ID, ack); err != nil {
			return err
		}
	}
	return nil
}

// AckRemoteAsk is the request payload for POST /v1/asks/{id}/ack.
type AckRemoteAsk struct {
	Status           string  `json:"status"`
	SelectedOptionID *string `json:"selected_option_id"`
	AnswerText       *string `json:"answer_text"`
	AnsweredBy       *string `json:"answered_by"`
	AnsweredAt       *string `json:"answered_at"`
}

// AckAsk acknowledges or reports a local resolution for askID on Gian-IM.
func (b *AsksBridge) AckAsk(ctx context.Context, askID string, ack AckRemoteAsk) error {
	if !b.configured() || strings.TrimSpace(askID) == "" {
		return nil
	}
	var out struct {
		Ask RemoteAsk `json:"ask"`
	}
	path := "/v1/asks/" + url.PathEscape(askID) + "/ack"
	_, _, _, err := b.client.doJSON(ctx, http.MethodPost, path, nil, ack, true, "", &out)
	return err
}

// CancelAsk notifies Gian-IM that askID was cancelled locally.
// HTTP 404 is ignored gracefully when the remote server is not upgraded yet.
func (b *AsksBridge) CancelAsk(ctx context.Context, askID string) error {
	if !b.configured() || strings.TrimSpace(askID) == "" {
		return nil
	}
	path := "/v1/asks/" + url.PathEscape(askID) + "/cancel"
	status, _, _, err := b.client.doJSON(ctx, http.MethodPost, path, nil, nil, true, "", nil)
	if err != nil && status == http.StatusNotFound {
		return nil
	}
	if se, ok := AsServerError(err); ok && se.Status == http.StatusNotFound {
		return nil
	}
	return err
}

func ParseRemoteAskExpiry(ask RemoteAsk) (time.Time, error) {
	return time.Parse(time.RFC3339Nano, ask.ExpiresAt)
}
