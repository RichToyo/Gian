package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

const (
	MaxMCPRequestBytes    = 1024 * 1024
	MaxConcurrentRequests = 32
	MCPProtocolVersion    = "2025-03-26"
)

var supportedMCPProtocolVersions = map[string]bool{
	"2025-06-18": true,
	"2025-03-26": true,
	"2024-11-05": true,
}

// ServerOptions configures the Streamable HTTP /internal/mcp server and /api/mcp/* routes.
type ServerOptions struct {
	Host       string // Must be loopback to register /internal/mcp
	Port       int
	Dispatcher *Dispatcher
	Connector  *connector.Service
}

// Server serves Streamable HTTP MCP at POST /internal/mcp and external MCP server
// registry + credential management endpoints at /api/mcp/*.
type Server struct {
	host         string
	port         int
	expectedHost string
	dispatcher   *Dispatcher
	conn         *connector.Service
	reqSem       chan struct{}
}

// NewServer constructs an MCP HTTP Server.
func NewServer(opts ServerOptions) (*Server, error) {
	if opts.Dispatcher == nil {
		return nil, errors.New("mcp server: dispatcher is required")
	}
	host := strings.TrimSpace(opts.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := opts.Port
	if port <= 0 {
		port = 8990
	}
	return &Server{
		host:         host,
		port:         port,
		expectedHost: net.JoinHostPort(host, strconv.Itoa(port)),
		dispatcher:   opts.Dispatcher,
		conn:         opts.Connector,
		reqSem:       make(chan struct{}, MaxConcurrentRequests),
	}, nil
}

// EndpointURL returns the exact loopback Streamable HTTP MCP URL matching expectedHost,
// or empty string if the server host is not loopback.
func (s *Server) EndpointURL() string {
	if s == nil || !config.IsLoopbackHost(s.host) {
		return ""
	}
	return "http://" + s.expectedHost + "/internal/mcp"
}

// RegisterInternalMCP mounts ONLY `/internal/mcp` (loopback-only guard) on mux,
// suitable for mounting on the Host's OutOfBandMux before Desktop/Web auth.
func (s *Server) RegisterInternalMCP(mux *http.ServeMux) {
	if config.IsLoopbackHost(s.host) {
		mux.HandleFunc("POST /internal/mcp", s.handleInternalMCP)
		mux.HandleFunc("GET /internal/mcp", s.handleMethodNotAllowed)
		mux.HandleFunc("DELETE /internal/mcp", s.handleMethodNotAllowed)
	}
}

// RegisterAPIRoutes mounts `/api/mcp/*` management routes on mux (inside Desktop/Web auth).
func (s *Server) RegisterAPIRoutes(mux *http.ServeMux) {
	s.dispatcher.registerBrowserUseRoutes(mux)
	mux.HandleFunc("GET /api/mcp/tools", s.handleListBuiltinTools)
	mux.HandleFunc("GET /api/mcp/servers", s.handleListServers)
	guard := http.NewCrossOriginProtection()
	mux.HandleFunc("GET /api/mcp/agent-permissions", s.handleAgentPermissions)
	mux.Handle("PUT /api/mcp/agent-permissions", guard.Handler(http.HandlerFunc(s.handleSetAgentPermission)))
	mux.Handle("POST /api/mcp/servers", guard.Handler(http.HandlerFunc(s.handleCreateServer)))
	mux.HandleFunc("GET /api/mcp/servers/{id}", s.handleGetServer)
	mux.Handle("PATCH /api/mcp/servers/{id}", guard.Handler(http.HandlerFunc(s.handleUpdateServer)))
	mux.Handle("DELETE /api/mcp/servers/{id}", guard.Handler(http.HandlerFunc(s.handleDeleteServer)))
	mux.HandleFunc("POST /api/mcp/servers/{id}/health", s.handleServerHealth)
	mux.Handle("POST /api/mcp/servers/{id}/test", guard.Handler(http.HandlerFunc(s.handleServerTest)))

	mux.HandleFunc("GET /api/mcp/credentials", s.handleListCredentials)
	mux.HandleFunc("POST /api/mcp/credentials", s.handleCreateCredential)
	mux.HandleFunc("DELETE /api/mcp/credentials/{id}", s.handleRevokeCredential)
}

// RegisterRoutes mounts BOTH `/internal/mcp` (loopback-only guard!) and `/api/mcp/*`
// management routes on mux.
func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	s.RegisterInternalMCP(mux)
	s.RegisterAPIRoutes(mux)
}

func (s *Server) setSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}

func (s *Server) handleMethodNotAllowed(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	writeHTTPJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "mcp_method_not_allowed"})
}

func (s *Server) handleInternalMCP(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)

	// 1. Exact Host header check -> 421 mcp_host_required.
	if r.Host != s.expectedHost {
		writeHTTPJSON(w, http.StatusMisdirectedRequest, map[string]string{"error": "mcp_host_required"})
		return
	}

	// 2. ANY presence of Origin header (including empty Origin: ) forbidden -> 403 (P1-19).
	if _, hasOrigin := r.Header["Origin"]; hasOrigin {
		writeHTTPJSON(w, http.StatusForbidden, map[string]string{"error": "mcp_browser_origin_forbidden"})
		return
	}

	// 3. Validate Content-Type: application/json (P1-19).
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		writeHTTPJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "invalid_mcp_content_type"})
		return
	}

	// 4. Validate MCP-Protocol-Version header when present (P1-19).
	if pv := strings.TrimSpace(r.Header.Get("MCP-Protocol-Version")); pv != "" {
		if !supportedMCPProtocolVersions[pv] {
			writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported_mcp_protocol_version"})
			return
		}
	}

	// 5. Concurrency cap (32) -> 429 too_many_mcp_requests + Retry-After: 1.
	select {
	case s.reqSem <- struct{}{}:
		defer func() { <-s.reqSem }()
	default:
		w.Header().Set("Retry-After", "1")
		writeHTTPJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too_many_mcp_requests"})
		return
	}

	// 6. Bearer token authentication -> 401 invalid_tool_credential + WWW-Authenticate.
	actor, err := s.dispatcher.Credentials().AuthenticateBearer(r.Context(), r.Header.Get("Authorization"))
	if err != nil {
		w.Header().Set("WWW-Authenticate", `Bearer realm="gian-tool"`)
		writeHTTPJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid_tool_credential"})
		return
	}

	// 7. Max body 1 MiB -> 413 mcp_request_too_large.
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, MaxMCPRequestBytes+1))
	if err != nil {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_mcp_json"})
		return
	}
	if len(rawBody) > MaxMCPRequestBytes {
		writeHTTPJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "mcp_request_too_large"})
		return
	}

	var rpcReq struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(rawBody, &rpcReq); err != nil || rpcReq.JSONRPC != "2.0" || rpcReq.Method == "" {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_mcp_json"})
		return
	}

	// Validate JSON-RPC id: omitted/null = notification; otherwise MUST be JSON string or number (P1-19).
	trimmedID := bytes.TrimSpace(rpcReq.ID)
	if len(trimmedID) == 0 || bytes.Equal(trimmedID, []byte("null")) {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	reqIDStr, validID := parseValidJSONRPCID(trimmedID)
	if !validID {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_mcp_json"})
		return
	}

	// Global stdio controllers also advertise gian_call. Give the session
	// dispatcher an unambiguous name even when a client flattens namespaces.
	bot := actor.Kind == ActorInternalSession && actor.Role == RolePABot
	if rpcReq.Method == "tools/list" || rpcReq.Method == "initialize" {
		actor.Grants = s.dispatcher.visibleGrants(r.Context(), actor)
	}
	switch rpcReq.Method {
	case "initialize":
		// The Antigravity connector tells sessions apart by these words: see
		// TestGreetingTellsSessionKinds before changing them.
		instructions := "Gian Tool MCP Server. Use canonical Gian tools or gian_call to interact with Gian Host."
		if bot {
			instructions = paprompt.TypedTools
		}
		if actor.HasGrant("schedule.create") {
			instructions += " When creating a recurring or one-shot automation via schedule.create, provide an explicit IANA timezone; the schedule is created immediately."
		}
		if bot {
			instructions += "\n" + paprompt.IMReplies
			if hints := FormatPAParamHints(actor.Grants); hints != "" {
				instructions += "\n" + hints
			}
		}
		writeJSONRPCResult(w, trimmedID, map[string]any{
			"protocolVersion": MCPProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "gian-host-mcp",
				"version": "0.8.8",
			},
			"instructions": instructions,
		})

	case "ping":
		writeJSONRPCResult(w, trimmedID, map[string]any{})

	case "tools/list":
		native, _, _ := s.dispatcher.cuaRequest(r.Context(), actor, "", nil)
		tools := make([]any, 0, len(actor.Grants)+2+len(native))
		if bot {
			for _, t := range paTools {
				if def, ok := t.definition(actor); ok {
					tools = append(tools, def)
				}
			}
		}
		for _, g := range actor.Grants {
			if def, ok := LookupTool(g); ok {
				tools = append(tools, def)
			}
		}
		for _, tool := range native {
			tools = append(tools, tool)
		}
		for _, tool := range s.stdioTools(r.Context(), actor) {
			tools = append(tools, tool)
		}
		dispatchers := []string{"gian_call"}
		if bot {
			dispatchers = append(dispatchers, botCall)
		}
		for _, name := range dispatchers {
			dispatch := buildCallTool(name, actor.Grants)
			if name != botCall && len(native) > 0 {
				props := dispatch.InputSchema["properties"].(map[string]any)
				method := props["method"].(map[string]any)
				values := method["enum"].([]any)
				for _, tool := range native {
					values = append(values, tool.Name)
				}
				method["enum"] = values
				dispatch.Description += " For cua_ tools, pass native arguments in params. Results are native MCP content; calls are not deduplicated."
				dispatch.Annotations.IdempotentHint = false
			}
			tools = append(tools, dispatch)
		}
		writeJSONRPCResult(w, trimmedID, map[string]any{
			"tools": tools,
		})

	case "tools/call":
		var callParams struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		decodeErr := json.Unmarshal(rpcReq.Params, &callParams)
		var targetMethod string
		var toolRes ToolResult
		typed, isTyped := lookupPATool(callParams.Name)
		if bot || isTyped || callParams.Name == botCall {
			// Preserve the JSON-RPC ID type. The empty string is a valid ID, and
			// missing/null IDs (notifications) were already handled above.
			callID := reqIDStr
			if trimmedID[0] == '"' {
				callID = "string:" + callID
			}
			invocation := s.dispatcher.beginPAInvocation(r.Context(), actor, callParams.Name, callID)
			r = r.WithContext(context.WithValue(r.Context(), paInvocationKey{}, invocation))
			defer func() { invocation.finish(r.Context(), s.dispatcher, targetMethod, toolRes) }()
		}
		if decodeErr != nil || strings.TrimSpace(callParams.Name) == "" {
			toolRes = errResult(reqIDStr, ErrCodeInvalidArgument, "invalid tools/call params")
			writeJSONRPCError(w, trimmedID, -32602, "invalid tools/call params")
			return
		}

		if denied := s.deniedAgentCall(r.Context(), actor, reqIDStr, callParams.Name, callParams.Arguments); denied != nil {
			writeJSONRPCResult(w, trimmedID, projectMCPCallResult(callParams.Name, *denied))
			return
		}
		name, args := callParams.Name, callParams.Arguments
		if !bot && (isTyped || name == botCall) {
			toolRes = errResult(reqIDStr, ErrCodePermissionDenied, "PA bot session required")
			writeJSONRPCError(w, trimmedID, -32602, fmt.Sprintf("unknown MCP tool %q", name))
			return
		}
		if isTyped {
			targetMethod, toolRes = s.dispatcher.callTypedPA(r.Context(), actor, reqIDStr, typed, args)
			writeJSONRPCResult(w, trimmedID, projectMCPCallResult(targetMethod, toolRes))
			return
		}
		if strings.HasPrefix(name, "stdio_") {
			toolRes = s.callStdio(w, r, actor, trimmedID, name, rpcReq.Params)
			return
		}
		if name == "gian_call" || (bot && name == botCall) {
			name, _ = args["method"].(string)
			if callParams.Name == botCall && strings.HasPrefix(name, "cua_") {
				toolRes = errResult(reqIDStr, ErrCodePermissionDenied, "use the dedicated computer tool")
				writeJSONRPCError(w, trimmedID, -32602, toolRes.Error.Message)
				return
			}
			if strings.HasPrefix(name, "cua_") {
				var ok bool
				if args, ok = args["params"].(map[string]any); !ok || len(callParams.Arguments) != 2 {
					s.dispatcher.logToolAccessAudit(r.Context(), actor, name, "denied", "invalid_argument")
					toolRes = errResult(reqIDStr, ErrCodeInvalidArgument, "expected method and native params")
					writeJSONRPCError(w, trimmedID, -32602, "expected method and native params")
					return
				}
			}
		}
		if strings.HasPrefix(name, "cua_") {
			cuaStart := s.dispatcher.nowUTC()
			_, preTurnID, preBotID := s.dispatcher.resolveTraceIDs(r.Context(), actor)
			_, raw, err := s.dispatcher.cuaRequest(r.Context(), actor, name, args)
			toolRes = nativeToolResult(raw, err)
			if err != nil {
				if errors.Is(err, errAgentCUAOptOut) {
					denied := errResult(reqIDStr, ErrCodePermissionDenied, err.Error())
					s.dispatcher.recordMCPTrace(r.Context(), actor, name, args, denied, cuaStart, preTurnID, preBotID)
					writeJSONRPCResult(w, trimmedID, projectMCPCallResult(name, denied))
					return
				}
				s.dispatcher.recordMCPTrace(r.Context(), actor, name, args, errResult(reqIDStr, ErrCodeInvalidArgument, err.Error()), cuaStart, preTurnID, preBotID)
				writeJSONRPCError(w, trimmedID, -32602, err.Error())
				return
			}
			s.dispatcher.recordMCPTrace(r.Context(), actor, name, args, okResult(reqIDStr, nil), cuaStart, preTurnID, preBotID)
			writeJSONRPCResult(w, trimmedID, raw)
			return
		}

		if callParams.Name == "gian_call" || (bot && callParams.Name == botCall) {
			if m, ok := callParams.Arguments["method"].(string); ok {
				targetMethod = m
			}
			if callParams.Name == botCall {
				toolRes = s.dispatcher.dispatchPACall(r.Context(), actor, reqIDStr, targetMethod, callParams.Arguments)
			} else {
				toolRes = s.dispatcher.DispatchGianCall(r.Context(), actor, reqIDStr, callParams.Arguments)
			}
		} else {
			if _, ok := LookupTool(callParams.Name); !ok {
				toolRes = errResult(reqIDStr, ErrCodeInvalidArgument, "unknown MCP tool")
				start := s.dispatcher.nowUTC()
				_, preTurnID, preBotID := s.dispatcher.resolveTraceIDs(r.Context(), actor)
				s.dispatcher.recordMCPTrace(r.Context(), actor, callParams.Name, callParams.Arguments, errResult(reqIDStr, ErrCodeInvalidArgument, fmt.Sprintf("unknown MCP tool %q", callParams.Name)), start, preTurnID, preBotID)
				writeJSONRPCError(w, trimmedID, -32602, fmt.Sprintf("unknown MCP tool %q", callParams.Name))
				return
			}
			targetMethod = callParams.Name
			toolRes = s.dispatcher.Dispatch(r.Context(), actor, reqIDStr, callParams.Name, callParams.Arguments, "")
		}

		writeJSONRPCResult(w, trimmedID, projectMCPCallResult(targetMethod, toolRes))

	default:
		writeJSONRPCError(w, trimmedID, -32601, fmt.Sprintf("unknown JSON-RPC method %q", rpcReq.Method))
	}
}

// Keep PA shorthand local to this envelope. Only the canonical call can
// authorize and enumerate memory; never use the filter for filesystem access.
func (d *Dispatcher) dispatchPACall(ctx context.Context, actor Actor, reqID, method string, args map[string]any) ToolResult {
	if def, ok := LookupTool(method); ok && !regularPAMethod(def) {
		return errResult(reqID, ErrCodePermissionDenied, "use the dedicated method tool")
	}
	params, _ := args["params"].(map[string]any)
	if params == nil {
		return d.DispatchGianCall(ctx, actor, reqID, args)
	}
	var prefix string
	switch method {
	case "pa.memory.list":
		var err error
		prefix, err = memoryListPrefix(params)
		if err != nil {
			start := d.nowUTC()
			_, turnID, botID := d.resolveTraceIDs(ctx, actor)
			res := errResult(reqID, ErrCodeInvalidArgument, err.Error())
			d.recordMCPTrace(ctx, actor, method, params, res, start, turnID, botID)
			return res
		}
		delete(params, "path")
		delete(params, "prefix")
	case "pa.memory.read":
		if _, present := params["line"]; !present {
			params["line"] = 1
		}
		invocation, _ := ctx.Value(paInvocationKey{}).(*paInvocation)
		if n, ok := params["max_chars"].(float64); ok && n > pa.MaxMemoryReadChars && n == math.Trunc(n) && (invocation == nil || invocation.sample.Tool == botCall) {
			params["max_chars"] = pa.MaxMemoryReadChars
		}
	case "pa.routes":
		if _, present := params["difficulty"]; !present {
			params["difficulty"] = "standard"
		}
	}
	res := d.DispatchGianCall(ctx, actor, reqID, args)
	if !res.OK || prefix == "" {
		return res
	}
	data, _ := res.Data.(map[string]any)
	files, ok := data["files"].([]pa.MemoryTreeEntry)
	if !ok {
		return errResult(reqID, ErrCodeInternalError, "unexpected pa.memory.list result")
	}
	matches := make([]pa.MemoryTreeEntry, 0, len(files))
	for _, file := range files {
		if file.Path == prefix || strings.HasPrefix(file.Path, prefix+"/") {
			matches = append(matches, file)
		}
	}
	data["files"] = matches
	return res
}

func memoryListPrefix(params map[string]any) (string, error) {
	var prefix string
	for _, key := range []string{"path", "prefix"} {
		raw, present := params[key]
		if !present {
			continue
		}
		value, ok := raw.(string)
		value = strings.TrimSpace(value)
		// Reject parent segments before path.Clean can erase them.
		if !ok || len(value) > 1024 || path.IsAbs(value) || strings.ContainsAny(value, "\\\x00:") || strings.Contains("/"+value+"/", "/../") {
			return "", fmt.Errorf("pa.memory.list %s must be a safe relative path", key)
		}
		clean := path.Clean(value)
		if clean == "." {
			continue
		}
		if prefix != "" && clean != prefix {
			return "", errors.New("pa.memory.list path and prefix must agree")
		}
		prefix = clean
	}
	return prefix, nil
}

// parseValidJSONRPCID ensures JSON-RPC id is strictly a JSON string or finite number
// (rejecting objects {}, arrays [], booleans true/false) (P1-19).
func parseValidJSONRPCID(raw []byte) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	if raw[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return "", false
		}
		return s, true
	}
	if raw[0] == '-' || (raw[0] >= '0' && raw[0] <= '9') {
		var num json.Number
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&num); err != nil {
			return "", false
		}
		if _, eofErr := dec.Token(); !errors.Is(eofErr, io.EOF) {
			return "", false
		}
		if _, err := num.Float64(); err != nil {
			return "", false
		}
		return num.String(), true
	}
	return "", false
}

// projectMCPCallResult formats GianToolResult as an MCP tools/call result envelope.
// For `browser.screenshot`, strips `base64` from structuredContent and the JSON text
// block and emits it solely as a second MCP image content item.
func projectMCPCallResult(targetMethod string, res ToolResult) map[string]any {
	var imageBase64 string
	var imageMime string
	projected := res

	if targetMethod == "browser.screenshot" && res.OK {
		if dataMap, ok := res.Data.(map[string]any); ok {
			cloned := make(map[string]any, len(dataMap))
			for k, v := range dataMap {
				if k == "base64" {
					if b64, ok := v.(string); ok {
						imageBase64 = b64
					}
					continue
				}
				cloned[k] = v
			}
			if mt, ok := cloned["mime_type"].(string); ok && mt != "" {
				imageMime = mt
			} else {
				imageMime = "image/png"
			}
			projected.Data = cloned
		}
	}

	jsonBytes, _ := json.Marshal(projected)
	content := []map[string]any{
		{
			"type": "text",
			"text": string(jsonBytes),
		},
	}
	if imageBase64 != "" {
		content = append(content, map[string]any{
			"type":     "image",
			"data":     imageBase64,
			"mimeType": imageMime,
		})
	}

	out := map[string]any{
		"content":           content,
		"structuredContent": projected,
	}
	if !projected.OK {
		out["isError"] = true
	}
	return out
}

// --- /api/mcp/* External Server Registry & Credentials HTTP Handlers ---

func (s *Server) handleListBuiltinTools(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"protocol":  "gian.tool",
		"version":   1,
		"tools":     AllCanonicalTools(),
		"mutations": AllMutationMethodNames(),
		"errors":    AllErrorCodes(),
	})
}

func (s *Server) requireConnectorService(w http.ResponseWriter) *connector.Service {
	if s.conn == nil {
		writeHTTPJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "mcp server registry unavailable"})
		return nil
	}
	return s.conn
}

func (s *Server) handleListServers(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	list, err := svc.ListExternalConnectors(r.Context())
	if err != nil {
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"servers": list})
}

func (s *Server) handleCreateServer(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	var req connector.ExternalConnectorInput
	req.Enabled = true
	if err := json.NewDecoder(io.LimitReader(r.Body, MaxMCPRequestBytes)).Decode(&req); err != nil {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	created, err := svc.CreateExternalConnectorWithSecrets(r.Context(), req)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, connector.ErrInvalidArgument) {
			status = http.StatusBadRequest
		}
		writeHTTPJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusCreated, created)
}

func (s *Server) handleGetServer(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	srv, err := svc.GetExternalConnector(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, connector.ErrNotFound) {
			writeHTTPJSON(w, http.StatusNotFound, map[string]string{"error": "mcp server not found"})
			return
		}
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, srv)
}

func (s *Server) handleUpdateServer(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	var patch map[string]any
	if err := json.NewDecoder(io.LimitReader(r.Body, MaxMCPRequestBytes)).Decode(&patch); err != nil {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	updated, err := svc.UpdateExternalConnector(r.Context(), r.PathValue("id"), patch)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, connector.ErrNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, connector.ErrInvalidArgument) {
			status = http.StatusBadRequest
		}
		writeHTTPJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteServer(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	if err := svc.DeleteExternalConnector(r.Context(), r.PathValue("id")); err != nil {
		if errors.Is(err, connector.ErrNotFound) {
			writeHTTPJSON(w, http.StatusNotFound, map[string]string{"error": "mcp server not found"})
			return
		}
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleServerHealth(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	health, err := svc.CheckExternalHealth(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, connector.ErrNotFound) {
			writeHTTPJSON(w, http.StatusNotFound, map[string]string{"error": "mcp server not found"})
			return
		}
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, health)
}

func (s *Server) handleServerTest(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	svc := s.requireConnectorService(w)
	if svc == nil {
		return
	}
	res, err := svc.TestExternalConnector(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, connector.ErrNotFound) {
			writeHTTPJSON(w, http.StatusNotFound, map[string]string{"error": "mcp server not found"})
			return
		}
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, res)
}

func (s *Server) handleListCredentials(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	list, err := s.dispatcher.Credentials().ListCredentials(r.Context())
	if err != nil {
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"credentials": list})
}

func (s *Server) handleCreateCredential(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	var req struct {
		ActorKind         string   `json:"actor_kind"`
		ClientID          string   `json:"client_id"`
		SessionID         string   `json:"session_id"`
		Role              string   `json:"role"`
		Grants            []string `json:"grants"`
		TTLSeconds        int64    `json:"ttl_seconds"`
		ChannelEpochReady bool     `json:"channel_epoch_ready"`
		SearchScope       string   `json:"search_scope"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, MaxMCPRequestBytes)).Decode(&req); err != nil {
		writeHTTPJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	var issued IssuedCredential
	var err error
	if req.ActorKind == string(ActorInternalSession) {
		scope := pa.SearchScope(req.SearchScope)
		if scope == "" {
			scope = pa.SearchScopeDM
		}
		issued, err = s.dispatcher.Credentials().IssueInternalSessionCredential(r.Context(), InternalCredentialOptions{
			SessionID:         req.SessionID,
			Role:              ActorRole(req.Role),
			Grants:            req.Grants,
			ChannelEpochReady: req.ChannelEpochReady,
			SearchScope:       scope,
		})
	} else {
		role := ActorRole(req.Role)
		if role == "" {
			role = RoleStandard
		}
		issued, err = s.dispatcher.Credentials().IssueExternalCredential(
			r.Context(),
			req.ClientID,
			role,
			req.Grants,
			time.Duration(req.TTLSeconds)*time.Second,
		)
	}
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, ErrCredentialInvalid) {
			status = http.StatusBadRequest
		}
		writeHTTPJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusCreated, issued)
}

func (s *Server) handleRevokeCredential(w http.ResponseWriter, r *http.Request) {
	s.setSecurityHeaders(w)
	if err := s.dispatcher.Credentials().RevokeCredential(r.Context(), r.PathValue("id")); err != nil {
		if errors.Is(err, ErrInvalidCredential) {
			writeHTTPJSON(w, http.StatusNotFound, map[string]string{"error": "credential not found"})
			return
		}
		writeHTTPJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func writeHTTPJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONRPCResult(w http.ResponseWriter, id json.RawMessage, result any) {
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func writeJSONRPCError(w http.ResponseWriter, id json.RawMessage, code int, msg string) {
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    code,
			"message": msg,
		},
	})
}
