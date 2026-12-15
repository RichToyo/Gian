package desktop

import (
	"errors"
	"fmt"
)

// ErrBrokerUnavailable is returned when a Desktop UDS broker socket path is not configured
// (for example in headless or standalone development mode).
var ErrBrokerUnavailable = errors.New("desktop: broker socket unavailable")

// BrokerError represents an HTTP error response returned by a Desktop UDS broker.
type BrokerError struct {
	Broker     string
	StatusCode int
	Code       string
	Message    string
	Retryable  bool
	Details    map[string]any
}

func (e *BrokerError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("desktop %s broker error (status=%d code=%s): %s", e.Broker, e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("desktop %s broker error (status=%d code=%s)", e.Broker, e.StatusCode, e.Code)
}
