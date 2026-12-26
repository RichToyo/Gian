package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

func newUnixHTTPClient(socketPath string, timeout time.Duration) *http.Client {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socketPath)
		},
		// The broker can retire or replace its socket between calls. An idle
		// connection would keep the old peer reachable after unlink.
		DisableKeepAlives: true,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type udsResponse struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

func postUnixJSON(
	ctx context.Context,
	client *http.Client,
	brokerName string,
	path string,
	payload any,
	maxRequestBytes int64,
	maxResponseBytes int64,
) (udsResponse, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return udsResponse{}, fmt.Errorf("desktop %s broker: marshal request: %w", brokerName, err)
	}
	if maxRequestBytes > 0 && int64(len(bodyBytes)) > maxRequestBytes {
		return udsResponse{}, fmt.Errorf("desktop %s broker: request exceeds %d bytes", brokerName, maxRequestBytes)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost"+path, bytes.NewReader(bodyBytes))
	if err != nil {
		return udsResponse{}, fmt.Errorf("desktop %s broker: build request: %w", brokerName, err)
	}
	req.Host = "localhost"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, application/octet-stream")

	resp, err := client.Do(req)
	if err != nil {
		return udsResponse{}, fmt.Errorf("desktop %s broker: request failed: %w", brokerName, err)
	}
	defer resp.Body.Close()

	limited := io.LimitReader(resp.Body, maxResponseBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return udsResponse{}, fmt.Errorf("desktop %s broker: read response: %w", brokerName, err)
	}
	if int64(len(raw)) > maxResponseBytes {
		return udsResponse{}, fmt.Errorf("desktop %s broker: response exceeded %d byte limit", brokerName, maxResponseBytes)
	}

	return udsResponse{
		StatusCode: resp.StatusCode,
		Header:     resp.Header.Clone(),
		Body:       raw,
	}, nil
}

func parseSimpleBrokerError(broker string, statusCode int, body []byte) error {
	var parsed struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(body, &parsed)
	code := parsed.Error
	if code == "" {
		code = http.StatusText(statusCode)
	}
	return &BrokerError{
		Broker:     broker,
		StatusCode: statusCode,
		Code:       code,
	}
}

func validateNonEmptySocket(socketPath string) error {
	if socketPath == "" {
		return ErrBrokerUnavailable
	}
	return nil
}

var errInvalidArgument = errors.New("desktop: invalid argument")
