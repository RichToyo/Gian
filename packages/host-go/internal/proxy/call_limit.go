package proxy

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// ErrNoAnswer means that the agent process runs but didn't answer a call in time. Whether it acted
// on the call is unknown.
var ErrNoAnswer = errors.New("the agent didn't answer in time")

type noAnswer struct {
	limit  time.Duration
	method string
}

func (e noAnswer) Error() string {
	limit := e.limit.String()
	if e.limit >= time.Minute {
		limit = fmt.Sprintf("%.0f minutes", e.limit.Minutes())
	}
	return fmt.Sprintf("the agent didn't answer within %s (%s)", limit, e.method)
}

func (noAnswer) Is(target error) bool {
	return target == ErrNoAnswer || target == context.DeadlineExceeded
}

// How long a call may take. Each limit is above what the agent connectors (packages/proxies-go)
// allow themselves for the same step, so a slow but healthy agent always answers first, if only
// with its own error. The longest are: 30 to 60 s until the agent's runtime is up, 60 s for one
// request, and 5 minutes to load a long conversation.
const (
	startLimit   = 2 * time.Minute // first answer of a new process, and every call without a conversation
	historyLimit = 7 * time.Minute // may start the runtime and load a long conversation first
)

func callLimit(method string) time.Duration {
	switch method {
	case "session.create", "session.fork", "session.replay", "session.native.list", "session.native.delete",
		"sidechat.create", "sidechat.resume", "turn.start":
		return historyLimit
	}
	return startLimit
}

// withCallLimit bounds ctx. When the limit is what ends the call, context.Cause is an ErrNoAnswer.
func (c *Client) withCallLimit(ctx context.Context, method string) (context.Context, context.CancelFunc) {
	limit := callLimit(method)
	if c.spec.CallLimit > 0 {
		limit = c.spec.CallLimit
	}
	return context.WithTimeoutCause(ctx, limit, noAnswer{limit, method})
}
