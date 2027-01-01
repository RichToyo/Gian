package connector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
)

// Legacy SSE receives its message endpoint on the GET stream. Never forward
// configured headers to an endpoint on another origin or through redirects.
func probeSSE(ctx context.Context, endpoint string, discover bool, headers map[string]string) ([]ToolSummary, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	client := &http.Client{Transport: systemproxy.NewTransport(), CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	request := func(method, target string, body io.Reader) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, method, target, body)
		if err != nil {
			return nil, errInvalidReply
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		if method == http.MethodGet {
			req.Header.Set("Accept", "text/event-stream")
		} else {
			req.Header.Set("Content-Type", "application/json")
		}
		return client.Do(req)
	}
	resp, err := request(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, connectionFailure(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		return nil, errInvalidReply
	}
	type event struct{ kind, data string }
	events := make(chan event, 1)
	go func() {
		defer close(events)
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(nil, MaxRPCBodyBytes)
		var kind string
		var data strings.Builder
		for scanner.Scan() {
			line := scanner.Text()
			if len(line) == 0 {
				if data.Len() > 0 {
					select {
					case events <- event{kind, data.String()}:
					case <-ctx.Done():
						return
					}
				}
				kind = ""
				data.Reset()
			} else if after, ok := strings.CutPrefix(line, "event:"); ok {
				kind = strings.TrimSpace(after)
			} else if after, ok := strings.CutPrefix(line, "data:"); ok {
				if data.Len()+len(after) > MaxRPCBodyBytes {
					return
				}
				data.WriteString(strings.TrimPrefix(after, " "))
				data.WriteByte('\n')
			}
		}
	}()
	next := func() (event, error) {
		select {
		case e, ok := <-events:
			if ok {
				return e, nil
			}
			return event{}, errInvalidReply
		case <-ctx.Done():
			return event{}, ctx.Err()
		}
	}
	base, err := url.Parse(endpoint)
	if err != nil {
		return nil, errInvalidReply
	}
	var target string
	for target == "" {
		e, err := next()
		if err != nil {
			return nil, err
		}
		if e.kind != "endpoint" {
			continue
		}
		ref, err := url.Parse(strings.TrimSpace(e.data))
		if err != nil {
			return nil, errInvalidReply
		}
		resolved := base.ResolveReference(ref)
		if resolved.Scheme != base.Scheme || !strings.EqualFold(resolved.Host, base.Host) || resolved.User != nil || resolved.Fragment != "" {
			return nil, errInvalidReply
		}
		target = resolved.String()
	}
	post := func(msg any) error {
		body, err := json.Marshal(msg)
		if err != nil {
			return errInvalidReply
		}
		reply, err := request(http.MethodPost, target, bytes.NewReader(body))
		if err != nil {
			return connectionFailure(err)
		}
		reply.Body.Close()
		if reply.StatusCode < 200 || reply.StatusCode >= 300 {
			return errInvalidReply
		}
		return nil
	}
	exchange := func(msg probeRequest, _ string) (json.RawMessage, error) {
		if err := post(msg); err != nil {
			return nil, err
		}
		if msg.ID == "" {
			return nil, nil
		}
		for {
			e, err := next()
			if err != nil {
				return nil, err
			}
			if e.kind != "message" && e.kind != "" {
				continue
			}
			reply := readMessage([]byte(e.data), msg.ID)
			if reply.reply != nil {
				if err := post(reply.reply); err != nil {
					return nil, err
				}
			} else if reply.failed {
				return nil, errInvalidReply
			} else if reply.result != nil {
				return reply.result, nil
			}
		}
	}
	tools, err := probeMCP(exchange, discover)
	if err != nil {
		return nil, err
	}
	var values []string
	for _, v := range headers {
		values = append(values, v)
	}
	return redactTools(tools, values), nil
}
