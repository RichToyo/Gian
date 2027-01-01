package session

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// dispatchContext keeps an in-flight steer alive after its originating window
// closes. An explicit shorter caller budget is retained, independently of its
// cancellation signal. Host shutdown always cancels the RPC.
func (m *Manager) dispatchContext(ctx context.Context) (context.Context, context.CancelFunc) {
	budget := 2 * time.Minute
	if deadline, ok := ctx.Deadline(); ok {
		budget = min(budget, time.Until(deadline))
	}
	runCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), budget)
	stop := context.AfterFunc(m.bgCtx, cancel)
	return runCtx, func() { stop(); cancel() }
}

func connectorErrorCode(err error) string {
	var rpcErr *proxy.RPCError
	if errors.As(err, &rpcErr) && rpcErr.Code == proxy.RPCDomainError && proxy.IsKnownDomainCode(rpcErr.DomainCodeValue()) {
		return string(rpcErr.DomainCodeValue())
	}
	return ""
}

func connectorErrorStatus(code string) int {
	switch proxy.DomainCode(code) {
	case proxy.DomainSessionBusy, proxy.DomainTurnNotFound, proxy.DomainConflict,
		proxy.DomainSessionClosed, proxy.DomainSessionStale:
		return http.StatusConflict
	case proxy.DomainSessionNotFound, proxy.DomainNativeSessionNotFound,
		proxy.DomainInteractionNotFound, proxy.DomainInteractionActionNotFound:
		return http.StatusNotFound
	case proxy.DomainCapabilityNotSupported:
		return http.StatusNotImplemented
	case proxy.DomainConfigRequired, proxy.DomainConfigValueInvalid, proxy.DomainConfigBindingInvalid:
		return http.StatusBadRequest
	case proxy.DomainRuntimeUnavailable, proxy.DomainNotInitialized:
		return http.StatusServiceUnavailable
	case proxy.DomainRuntimeAuthRequired:
		return http.StatusUnauthorized
	default:
		return http.StatusInternalServerError
	}
}
