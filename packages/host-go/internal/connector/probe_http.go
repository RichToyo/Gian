package connector

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
	"io"
	"net"
	"net/http"
	"strings"
	"syscall"
	"time"
)

func probeHTTP(ctx context.Context, endpoint string, discover bool, headerSets ...map[string]string) ([]ToolSummary, error) {
	headers := map[string]string{}
	if len(headerSets) > 0 {
		headers = headerSets[0]
	}
	client := &http.Client{Transport: systemproxy.NewTransport(), CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	defer client.CloseIdleConnections()
	var sessionID, protocol string
	defer func() {
		if sessionID == "" {
			return
		}
		// Best effort only: servers may not support session termination.
		closeCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		defer cancel()
		req, err := http.NewRequestWithContext(closeCtx, http.MethodDelete, endpoint, nil)
		if err != nil {
			return
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		req.Header.Set("Mcp-Session-Id", sessionID)
		if protocol != "" {
			req.Header.Set("MCP-Protocol-Version", protocol)
		}
		if resp, err := client.Do(req); err == nil {
			resp.Body.Close()
		}
	}()

	post := func(msg any) (*http.Response, error) {
		body, err := json.Marshal(msg)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if sessionID != "" {
			req.Header.Set("Mcp-Session-Id", sessionID)
		}
		if protocol != "" {
			req.Header.Set("MCP-Protocol-Version", protocol)
		}
		return client.Do(req)
	}
	answer := func(reply *clientReply) error {
		resp, err := post(reply)
		if err == nil {
			resp.Body.Close()
		}
		return err
	}
	exchange := func(msg probeRequest, version string) (json.RawMessage, error) {
		protocol = version
		resp, err := post(msg)
		if err != nil {
			return nil, connectionFailure(err)
		}
		defer resp.Body.Close()
		if msg.ID == "" && resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return nil, nil
		}
		if resp.StatusCode != http.StatusOK {
			return nil, probeFailure{reason: "http_status", text: fmt.Sprintf("the server answered with HTTP %d", resp.StatusCode), status: resp.StatusCode}
		}
		limit := int64(MaxRPCBodyBytes)
		if msg.Method == "initialize" {
			sessionID = resp.Header.Get("Mcp-Session-Id")
			limit = 256 << 10
		}
		reader := &io.LimitedReader{R: resp.Body, N: limit + 1}
		if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
			return readEventStream(reader, msg.ID, answer)
		}
		raw, err := io.ReadAll(reader)
		if err != nil || reader.N == 0 {
			return nil, errInvalidReply
		}
		if got := readMessage(raw, msg.ID); got.result != nil && !got.failed {
			return got.result, nil
		}
		return nil, errInvalidReply
	}
	tools, err := probeMCP(exchange, discover)
	if err != nil {
		return nil, err
	}
	values := []string{sessionID}
	for _, v := range headers {
		values = append(values, v)
	}
	return redactTools(tools, values), nil
}

// connectionFailure says why there is no connection, without the address.
func connectionFailure(err error) error {
	var dns *net.DNSError
	var certificate *tls.CertificateVerificationError
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		return probeFailure{reason: "refused", text: "connection refused"}
	case errors.As(err, &dns):
		return probeFailure{reason: "no_host", text: "host not found"}
	case errors.As(err, &certificate):
		return probeFailure{reason: "certificate", text: "the certificate is not trusted"}
	}
	return probeFailure{reason: "no_connection", text: "no connection"}
}

// Stop at the response event, not EOF: the server can keep an SSE stream open.
// A request of the server's own in the stream is answered with its own POST.
func readEventStream(reader *io.LimitedReader, id string, answer func(*clientReply) error) (json.RawMessage, error) {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(nil, MaxRPCBodyBytes)
	var data bytes.Buffer
	for open := true; open; {
		open = scanner.Scan()
		if reader.N == 0 || (!open && scanner.Err() != nil) {
			return nil, errInvalidReply
		}
		line := scanner.Bytes()
		if after, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			data.Write(after)
			data.WriteByte('\n')
			continue
		}
		if (open && len(line) > 0) || data.Len() == 0 {
			continue
		}
		msg := readMessage(data.Bytes(), id)
		data.Reset()
		if msg.reply != nil {
			if err := answer(msg.reply); err != nil {
				return nil, err
			}
		} else if msg.failed {
			return nil, errInvalidReply
		} else if msg.result != nil {
			return msg.result, nil
		}
	}
	return nil, errInvalidReply
}
