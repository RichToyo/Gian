package mcp

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

//go:embed canonical_schemas.json
var canonicalSchemasJSON []byte

// forbiddenRootKeywords are rejected by OpenAI Chat Completions / Responses / Gemini.
var forbiddenRootKeywords = map[string]bool{
	"oneOf": true,
	"anyOf": true,
	"allOf": true,
	"enum":  true,
	"const": true,
	"not":   true,
}

// forbiddenAnywhereKeywords break cross-provider portability (OpenAI / Gemini / Anthropic).
var forbiddenAnywhereKeywords = map[string]bool{
	"oneOf":            true,
	"allOf":            true,
	"not":              true,
	"const":            true,
	"if":               true,
	"then":             true,
	"else":             true,
	"dependentSchemas": true,
	"$ref":             true,
	"$defs":            true,
	"definitions":      true,
}

// ValidatePortableSchema enforces the exact cross-provider portable JSON Schema
// subset (02-proxy-mcp-im-contract.md Section 2.1, packages/tool-mcp/src/portable.ts).
func ValidatePortableSchema(toolName string, schema map[string]any) error {
	if schema == nil {
		return fmt.Errorf("tool %q: schema is nil", toolName)
	}
	if typ, _ := schema["type"].(string); typ != "object" {
		return fmt.Errorf("tool %q: root schema type must be \"object\", got %v", toolName, schema["type"])
	}
	for k := range forbiddenRootKeywords {
		if _, exists := schema[k]; exists {
			return fmt.Errorf("tool %q: forbidden root keyword %q", toolName, k)
		}
	}
	return validatePortableNode(toolName, "$", schema)
}

func validatePortableNode(toolName, path string, node any) error {
	m, ok := node.(map[string]any)
	if !ok {
		return nil
	}
	for k := range forbiddenAnywhereKeywords {
		if _, exists := m[k]; exists {
			return fmt.Errorf("tool %q at %s: forbidden keyword %q", toolName, path, k)
		}
	}
	if t, exists := m["type"]; exists {
		if _, isStr := t.(string); !isStr {
			return fmt.Errorf("tool %q at %s: \"type\" must be a single string, got %T", toolName, path, t)
		}
		if t == "array" {
			if _, hasItems := m["items"]; !hasItems {
				return fmt.Errorf("tool %q at %s: array schema must declare \"items\"", toolName, path)
			}
		}
	}
	if props, ok := m["properties"].(map[string]any); ok {
		for k, v := range props {
			if err := validatePortableNode(toolName, path+".properties."+k, v); err != nil {
				return err
			}
		}
	}
	if items, ok := m["items"]; ok {
		if err := validatePortableNode(toolName, path+".items", items); err != nil {
			return err
		}
	}
	if anyOf, ok := m["anyOf"].([]any); ok {
		for i, branch := range anyOf {
			if err := validatePortableNode(toolName, fmt.Sprintf("%s.anyOf[%d]", path, i), branch); err != nil {
				return err
			}
		}
	}
	if ap, ok := m["additionalProperties"].(map[string]any); ok {
		if err := validatePortableNode(toolName, path+".additionalProperties", ap); err != nil {
			return err
		}
	}
	return nil
}

type embeddedToolSchema struct {
	Name        string          `json:"name"`
	Kind        MethodKind      `json:"kind"`
	Signature   string          `json:"signature"`
	Description string          `json:"description"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations ToolAnnotations `json:"annotations"`
}

var (
	canonicalTools     []ToolDefinition
	canonicalToolByKey map[string]ToolDefinition
)

func init() {
	var raw []embeddedToolSchema
	if err := json.Unmarshal(canonicalSchemasJSON, &raw); err != nil {
		panic(fmt.Sprintf("mcp: failed to parse embedded canonical_schemas.json: %v", err))
	}
	canonicalTools = make([]ToolDefinition, 0, len(raw))
	canonicalToolByKey = make(map[string]ToolDefinition, len(raw))
	for _, r := range raw {
		def := ToolDefinition{
			Name:        r.Name,
			Kind:        r.Kind,
			Description: r.Description,
			Signature:   r.Signature,
			InputSchema: r.InputSchema,
			Annotations: r.Annotations,
		}
		canonicalTools = append(canonicalTools, def)
		canonicalToolByKey[def.Name] = def
	}
}

// AllCanonicalTools returns a copy of all canonical Gian Tool definitions.
func AllCanonicalTools() []ToolDefinition {
	out := make([]ToolDefinition, len(canonicalTools))
	copy(out, canonicalTools)
	return out
}

// LookupTool returns a canonical tool definition by name.
func LookupTool(name string) (ToolDefinition, bool) {
	t, ok := canonicalToolByKey[name]
	return t, ok
}

// AllMethodNames returns all canonical method names in canonical order.
func AllMethodNames() []string {
	out := make([]string, len(canonicalTools))
	for i, t := range canonicalTools {
		out[i] = t.Name
	}
	return out
}

// AllMutationMethodNames returns the 50 write mutation method names requiring idempotency_key.
func AllMutationMethodNames() []string {
	out := make([]string, 0, 40)
	for _, t := range canonicalTools {
		if t.Kind == KindWrite {
			out = append(out, t.Name)
		}
	}
	return out
}

// BuildGianCallTool constructs the actor-narrowed `gian_call` compatibility dispatcher tool
// matching TS packages/tool-mcp/src/schemas.ts `dispatcherDefinition` verbatim (P1-14).
func BuildGianCallTool(granted []string) ToolDefinition {
	return buildCallTool("gian_call", granted)
}

const botCall = "gian_pa_call"

// Both PA surfaces operate within Gian grants and ownership checks. Stopping
// a worker turn, toggling a session archive, canceling a job and retiring a
// schedule control Gian state without deleting external data or OS resources.
// Keep these closed-world controls explicitly non-destructive on the wire:
// Codex with approval_policy=never can otherwise silently block a runaway
// worker's stop request or prevent job and schedule management.
func paToolAnnotations() ToolAnnotations {
	return ToolAnnotations{ReadOnlyHint: true, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: false}
}

// Use the same narrow exception for discovery and dispatch. Keep the
// canonical annotations for callers outside the PA tools unchanged.
func regularPAMethod(def ToolDefinition) bool {
	if def.Annotations.OpenWorldHint {
		return false
	}
	switch def.Name {
	case "session.stop", "session.archive", "pa.job.cancel", "schedule.archive":
		return true
	}
	return !def.Annotations.DestructiveHint
}

func buildCallTool(toolName string, granted []string) ToolDefinition {
	allowed := make(map[string]bool, len(granted))
	enumVals := make([]any, 0, len(granted))
	for _, name := range granted {
		if def, ok := canonicalToolByKey[name]; ok && !allowed[name] && (toolName != botCall || regularPAMethod(def)) {
			allowed[name] = true
			enumVals = append(enumVals, name)
		}
	}
	annotations := ToolAnnotations{ReadOnlyHint: false, DestructiveHint: false, IdempotentHint: true, OpenWorldHint: false}
	if toolName == botCall {
		annotations = paToolAnnotations()
	}
	sigs := make([]string, 0, len(allowed))
	for _, def := range canonicalTools {
		if allowed[def.Name] {
			sig := def.Signature
			if toolName == botCall {
				sig = paCallSignature(def)
				annotations.ReadOnlyHint = annotations.ReadOnlyHint && def.Annotations.ReadOnlyHint
				annotations.IdempotentHint = annotations.IdempotentHint && def.Annotations.IdempotentHint
			}
			sigs = append(sigs, sig)
		}
	}
	writeHint := "; (write) methods also need idempotency_key"
	if toolName == botCall {
		writeHint = ""
	}
	paramsDesc := "Exact params object of the selected method, with no other fields. For kind=native_choice, pass one advertised native_options[].optionId as native_option_id and omit decision. Fields per method (* required; strings unless typed; = lists the allowed values" + writeHint + "): " + strings.Join(sigs, "; ")
	desc := "Call any canonical Gian Tool method with the same params as its method-specific tool. Use this compatibility dispatcher when a method-specific MCP tool is deferred or not visible; it adds no domain behavior. params lists each method's exact fields."
	keyDesc := "Required for the (write) methods; omit for reads. Reuse only to retry the exact same call."
	keyMinLength := float64(1)
	if toolName == botCall {
		keyMinLength = 0
		hints := FormatPAParamHints(granted)
		if hints == "" {
			hints = paprompt.PAEnvelope
		}
		desc = "Compatibility fallback for advanced PA methods. Prefer typed tools. See params for exact fields.\n" + hints
		keyDesc = paprompt.PAWriteRule
		paramsDesc = keyDesc + " " + paramsDesc
	}
	return ToolDefinition{
		Name:        toolName,
		Kind:        KindRead,
		Description: desc,
		Signature:   toolName + " {method*, params*, idempotency_key}",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"method": map[string]any{
					"type":        "string",
					"enum":        enumVals,
					"description": "Canonical Gian Tool method name.",
				},
				"params": map[string]any{
					"type":                 "object",
					"additionalProperties": true,
					"description":          paramsDesc,
				},
				"idempotency_key": map[string]any{
					"type":        "string",
					"minLength":   keyMinLength,
					"maxLength":   float64(256),
					"description": keyDesc,
				},
			},
			"required":             []any{"method", "params"},
			"additionalProperties": false,
		},
		Annotations: annotations,
	}
}

func paCallSignature(def ToolDefinition) string {
	switch def.Name {
	case "pa.connectors.list":
		return def.Signature + " " + paprompt.PAConnectorList
	case "pa.routes":
		return strings.Replace(def.Signature, "difficulty*", "difficulty", 1) + " " + paprompt.PARoutesDefault
	case "pa.memory.list":
		return def.Signature + " " + paprompt.PAMemoryListFilter
	case "pa.memory.read":
		return strings.Replace(def.Signature, "line*", "line", 1) + " " + paprompt.PAMemoryDefault
	case "schedule.preview":
		return def.Signature + " " + paprompt.PAPreviewLimit
	}
	return def.Signature
}

// topPAParamHintMethods lists the highest-frequency PA methods whose canonical
// signatures are eagerly surfaced on gian_pa_call and PA onboarding instructions.
var topPAParamHintMethods = []string{
	"im.messages.send",
	"pa.delegate",
	"pa.work",
	"pa.routes",
	"pa.memory.list",
	"pa.memory.read",
	"pa.connectors.list",
	"schedule.preview",
	"session.send",
}

// FormatPAParamHints returns an ultra-concise, schema-derived parameter hint
// block for the top PA methods granted to an actor.
func FormatPAParamHints(granted []string) string {
	allowed := make(map[string]bool, len(granted))
	for _, g := range granted {
		allowed[g] = true
	}
	lines := make([]string, 0, len(topPAParamHintMethods)+2)
	for _, name := range topPAParamHintMethods {
		if !allowed[name] {
			continue
		}
		def, ok := canonicalToolByKey[name]
		if !ok {
			continue
		}
		line := "- " + paCallSignature(def)
		switch name {
		case "pa.delegate":
			line += "\n  " + paprompt.PADelegateExample
		case "pa.routes":
			// Show the direct tool's contract alongside the PA shorthand.
			line = "- pa.routes: " + paprompt.PARoutesDefault + "\n  Direct tool - " + def.Signature
		}
		lines = append(lines, line)
	}
	var writes []string
	for _, name := range []string{"pa.memory.write", "schedule.create", "session.stop", "session.archive", "pa.job.cancel", "schedule.archive", "pa.connectors.create", "pa.connectors.rotate", "pa.connectors.revoke", "pa.deadline"} {
		if allowed[name] && canonicalToolByKey[name].Kind == KindWrite {
			writes = append(writes, name)
		}
	}
	if len(writes) > 0 {
		lines = append(lines, "- Also (write): "+strings.Join(writes, ", "))
	}
	if len(lines) == 0 {
		return ""
	}
	return paprompt.PAEnvelope + "\n" + strings.Join(lines, "\n")
}

// commonParamAliases maps frequently guessed non-canonical parameter names to
// candidate canonical names. Hints are emitted only when the candidate exists
// in the tool's canonical schema; aliases are never silently accepted.
var commonParamAliases = map[string][]string{
	"body":         {"text"},
	"message":      {"text"},
	"content":      {"text"},
	"prompt":       {"spec", "text"},
	"instructions": {"spec"},
	"task":         {"spec"},
	"action":       {"method", "decision"},
	"tool":         {"method"},
	"name":         {"method", "title"},
	"arguments":    {"params"},
	"args":         {"params"},
	"thread_id":    {"root_id"},
}

var gianCallFieldAliases = map[string]string{
	"action":    "method",
	"tool":      "method",
	"name":      "method",
	"arguments": "params",
	"args":      "params",
	"input":     "params",
	"payload":   "params",
}

func suggestCanonicalParam(unknown string, props map[string]any) string {
	candidates := commonParamAliases[unknown]
	if len(candidates) == 0 {
		candidates = commonParamAliases[strings.ToLower(unknown)]
	}
	for _, c := range candidates {
		if _, ok := props[c]; ok {
			return c
		}
	}
	return ""
}

func suggestGianCallField(unknown string) string {
	if target, ok := gianCallFieldAliases[unknown]; ok {
		return target
	}
	return gianCallFieldAliases[strings.ToLower(unknown)]
}

func validateGianCallEnvelopeFields(args map[string]any) error {
	keys := make([]string, 0, len(args))
	for k := range args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if k != "method" && k != "params" && k != "idempotency_key" {
			if hint := suggestGianCallField(k); hint != "" {
				return fmt.Errorf("unknown gian_call field %q (use %q instead). Accepted fields: gian_call {method*, params*, idempotency_key}", k, hint)
			}
			return fmt.Errorf("unknown gian_call field %q. Accepted fields: gian_call {method*, params*, idempotency_key}", k)
		}
	}
	return nil
}

// ValidateToolParams recursively validates params against a canonical tool's input schema
// using Unicode codepoint string lengths matching JSON Schema / JS semantics (P1-14, P2-3).
func ValidateToolParams(def ToolDefinition, params map[string]any) error {
	if params == nil {
		params = map[string]any{}
	}
	props, _ := def.InputSchema["properties"].(map[string]any)
	reqList := schemaStrSlice(def.InputSchema["required"])

	keys := make([]string, 0, len(params))
	for k := range params {
		if k == "idempotency_key" {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, k := range keys {
		if _, allowed := props[k]; !allowed {
			if hint := suggestCanonicalParam(k, props); hint != "" {
				return fmt.Errorf("unknown parameter %q (use %q instead). Accepted params: %s", k, hint, def.Signature)
			}
			return fmt.Errorf("unknown parameter %q. Accepted params: %s", k, def.Signature)
		}
	}
	for _, r := range reqList {
		if r == "idempotency_key" {
			continue
		}
		v, exists := params[r]
		if !exists || v == nil {
			if def.Name == "pa.delegate" {
				return fmt.Errorf("missing required parameter %q. Required params: %s. Accepted params: %s", r, paprompt.PADelegateRequired, def.Signature)
			}
			return fmt.Errorf("missing required parameter %q. Accepted params: %s", r, def.Signature)
		}
	}
	for _, k := range keys {
		v := params[k]
		ps, _ := props[k].(map[string]any)
		if err := validateValueAgainstSchema(k, v, ps); err != nil {
			return fmt.Errorf("%s. Accepted params: %s", err.Error(), def.Signature)
		}
	}
	return nil
}

func validateValueAgainstSchema(name string, v any, schema map[string]any) error {
	if schema == nil {
		return nil
	}
	if anyOf, ok := schema["anyOf"].([]any); ok {
		for _, branch := range anyOf {
			bs, _ := branch.(map[string]any)
			if validateValueAgainstSchema(name, v, bs) == nil {
				return nil
			}
		}
		return fmt.Errorf("parameter %q does not match allowed types", name)
	}
	typ, _ := schema["type"].(string)
	switch typ {
	case "null":
		if v != nil {
			return fmt.Errorf("parameter %q must be null", name)
		}
	case "string":
		s, ok := v.(string)
		if !ok {
			return fmt.Errorf("parameter %q must be a string", name)
		}
		// P2-3: Measure Unicode codepoints (matching JSON Schema), NOT raw UTF-8 bytes!
		runeLen := int64(utf8.RuneCountInString(s))
		if minL, ok := schemaInt64(schema["minLength"]); ok && runeLen < minL {
			return fmt.Errorf("parameter %q must be at least %d chars", name, minL)
		}
		if maxL, ok := schemaInt64(schema["maxLength"]); ok && runeLen > maxL {
			return fmt.Errorf("parameter %q exceeds max length %d", name, maxL)
		}
		if pat, ok := schema["pattern"].(string); ok && pat != "" {
			if re, err := regexp.Compile(pat); err == nil && !re.MatchString(s) {
				return fmt.Errorf("parameter %q does not match required format", name)
			}
		}
		if enumVals, ok := schema["enum"].([]any); ok && len(enumVals) > 0 {
			matched := false
			for _, ev := range enumVals {
				if es, ok := ev.(string); ok && es == s {
					matched = true
					break
				}
			}
			if !matched {
				return fmt.Errorf("parameter %q has invalid value %q", name, s)
			}
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return fmt.Errorf("parameter %q must be a boolean", name)
		}
	case "number":
		switch v.(type) {
		case float64, int, int64:
		default:
			return fmt.Errorf("parameter %q must be a number", name)
		}
	case "integer":
		var n int64
		switch num := v.(type) {
		case float64:
			if num != float64(int64(num)) {
				return fmt.Errorf("parameter %q must be an integer", name)
			}
			n = int64(num)
		case int:
			n = int64(num)
		case int64:
			n = num
		default:
			return fmt.Errorf("parameter %q must be an integer", name)
		}
		if minV, ok := schemaInt64(schema["minimum"]); ok && n < minV {
			return fmt.Errorf("parameter %q must be >= %d", name, minV)
		}
		if maxV, ok := schemaInt64(schema["maximum"]); ok && n > maxV {
			return fmt.Errorf("parameter %q must be <= %d", name, maxV)
		}
	case "array":
		arr, ok := v.([]any)
		if !ok {
			return fmt.Errorf("parameter %q must be an array", name)
		}
		if minItems, ok := schemaInt64(schema["minItems"]); ok && int64(len(arr)) < minItems {
			return fmt.Errorf("parameter %q requires at least %d items", name, minItems)
		}
		if maxItems, ok := schemaInt64(schema["maxItems"]); ok && int64(len(arr)) > maxItems {
			return fmt.Errorf("parameter %q exceeds max items %d", name, maxItems)
		}
		if itemSchema, ok := schema["items"].(map[string]any); ok {
			for i, item := range arr {
				if err := validateValueAgainstSchema(fmt.Sprintf("%s[%d]", name, i), item, itemSchema); err != nil {
					return err
				}
			}
		}
	case "object":
		obj, ok := v.(map[string]any)
		if !ok {
			return fmt.Errorf("parameter %q must be an object", name)
		}
		subProps, hasProps := schema["properties"].(map[string]any)
		if hasProps {
			if ap, hasAP := schema["additionalProperties"].(bool); hasAP && !ap {
				for sk := range obj {
					if _, allowed := subProps[sk]; !allowed {
						return fmt.Errorf("parameter %q contains unknown key %q", name, sk)
					}
				}
			}
			for _, rk := range schemaStrSlice(schema["required"]) {
				if rv, exists := obj[rk]; !exists || rv == nil {
					return fmt.Errorf("parameter %q missing required key %q", name, rk)
				}
			}
			// Recursive validation of every nested property value.
			for sk, sv := range obj {
				if ps, ok := subProps[sk].(map[string]any); ok {
					if err := validateValueAgainstSchema(name+"."+sk, sv, ps); err != nil {
						return err
					}
				}
			}
		} else if apSchema, ok := schema["additionalProperties"].(map[string]any); ok {
			for sk, sv := range obj {
				if err := validateValueAgainstSchema(name+"."+sk, sv, apSchema); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func schemaStrSlice(v any) []string {
	switch list := v.(type) {
	case []string:
		return list
	case []any:
		out := make([]string, 0, len(list))
		for _, item := range list {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

func schemaInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		return int64(n), true
	default:
		return 0, false
	}
}
