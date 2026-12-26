package slackbridge

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// SlackRequestError is a Slack request that ended without Slack's own verdict:
// no answer at all, an HTTP error, or an answer that can't be read.
type SlackRequestError struct {
	Method     string
	Status     int           // HTTP status; 0 without an answer
	RetryAfter time.Duration // from the Retry-After header
	Sent       bool          // Slack may have received the request
	message    string
}

func (e *SlackRequestError) Error() string { return e.message }

// notShownError marks a failure before the step that makes something visible
// in Slack, for example while the bytes of a file are being transferred.
type notShownError struct{ err error }

func (e *notShownError) Error() string { return e.err.Error() }
func (e *notShownError) Unwrap() error { return e.err }

func notShown(err error) error {
	if err == nil {
		return nil
	}
	return &notShownError{err}
}

// attachmentError marks a local attachment that can't be read or is too large.
// Another attempt would not change that.
type attachmentError struct{ err error }

func (e *attachmentError) Error() string { return e.err.Error() }
func (e *attachmentError) Unwrap() error { return e.err }

var (
	errNoSlackApp      = errors.New("no Slack app in channel")
	errWaitingForShare = errors.New("waiting for Slack file share timestamp")
	errUnconfirmed     = errors.New("slack did not confirm the message, and it can't be looked up")
)

// verdictKind says what a failed delivery means for the message.
type verdictKind int

const (
	verdictRefused  verdictKind = iota // it will never work: Slack said no, or it can't be sent
	verdictLimited                     // rate limited, not posted
	verdictOffline                     // the request never left this computer
	verdictNotSent                     // surely not posted, worth another attempt
	verdictUnclear                     // Slack may have posted it
	verdictNotReady                    // something here is missing that usually turns up soon
)

func (k verdictKind) String() string {
	return [...]string{"refused", "rate_limited", "offline", "not_sent", "unclear", "not_ready"}[k]
}

type verdict struct {
	kind       verdictKind
	retryAfter time.Duration
}

func judgeDelivery(err error) verdict {
	var early *notShownError
	if errors.As(err, &early) {
		v := judgeDelivery(early.err)
		if v.kind == verdictUnclear {
			v.kind = verdictNotSent
		}
		return v
	}
	var request *SlackRequestError
	if errors.As(err, &request) {
		switch {
		case request.Status == http.StatusTooManyRequests:
			return verdict{verdictLimited, request.RetryAfter}
		case request.Status == 0 && !request.Sent:
			return verdict{kind: verdictOffline}
		case request.Status == 0, request.Status == http.StatusOK,
			request.Status == http.StatusRequestTimeout, request.Status >= 500:
			return verdict{verdictUnclear, request.RetryAfter}
		}
		return verdict{kind: verdictRefused}
	}
	var api *SlackAPIError
	if errors.As(err, &api) {
		switch strings.ToLower(strings.TrimSpace(api.Code)) {
		case "ratelimited", "rate_limited":
			return verdict{verdictLimited, api.RetryAfter}
		case "request_timeout", "team_added_to_org":
			// The request arrived incomplete, or the workspace is being moved.
			return verdict{kind: verdictNotSent}
		case "internal_error", "fatal_error", "service_unavailable":
			// Slack documents that such a request may have succeeded in part.
			return verdict{verdictUnclear, api.RetryAfter}
		}
		return verdict{kind: verdictRefused}
	}
	var attachment *attachmentError
	if errors.Is(err, errUnconfirmed) || errors.As(err, &attachment) || ClassifyErrorCode(err) == ErrCodeMissingToken {
		return verdict{kind: verdictRefused}
	}
	var local *c.Error
	if errors.As(err, &local) && !local.Retryable() {
		return verdict{kind: verdictRefused}
	}
	return verdict{kind: verdictNotReady}
}

// parseRetryAfter reads both forms of the header: seconds or a date.
func parseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if seconds, err := strconv.Atoi(value); err == nil {
		return min(max(time.Duration(seconds), 0), 86400) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil {
		return min(max(at.Sub(now), 0), 24*time.Hour)
	}
	return 0
}
