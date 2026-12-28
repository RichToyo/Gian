package session

import (
	"encoding/json"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func interactionKind(kind string) string {
	switch kind {
	case "permission", "question", "choice", "confirmation":
		return kind
	case "approval", "command":
		return "permission"
	}
	return ""
}

// Keep decision constraints, never the raw proxy subject or tool input.
func approvalContext(d proxy.InteractionRequestedData, preview string) map[string]any {
	safe := map[string]any{}
	for _, k := range []string{"scopeOptions", "scope_options", "planActions", "plan_actions", "questions", "inputs", "actions", "cancelInputOptionalActions", "reason"} {
		if value, ok := d.Context[k]; ok {
			safe[k] = proxy.RedactDiagnosticValue(value)
		}
	}
	if preview != "" {
		safe["command"] = preview
	}
	if kind := interactionKind(d.Presentation.Kind); kind != "" {
		safe["interactionKind"] = kind
	}
	return safe
}

// Project only the provider's display target. The raw context can also contain
// credentials, private tool parameters, and fields unrelated to the decision.
func approvalPreview(d proxy.InteractionRequestedData) (category, subject, tool string) {
	switch d.Presentation.Kind {
	case "permission", "approval", "command":
		category = "other"
	case "exit_plan_mode", "plan":
		category = "exit_plan_mode"
	default:
		category = "question"
	}
	ctx := d.Context
	raw := ctx["subject"]
	record, _ := raw.(map[string]any)
	tool, _ = record["toolName"].(string)
	if tool == "" {
		tool, _ = ctx["toolName"].(string)
	}
	tool = proxy.RedactDiagnosticText(tool)
	preview, _ := record["inputPreview"].(string)
	var input map[string]any
	_ = json.Unmarshal([]byte(preview), &input)
	subject, _ = raw.(string)
	command := false
	switch strings.ToLower(tool) {
	case "bash", "shell", "powershell", "terminal", "exec", "execute", "run_command", "run_shell_command", "exec_command", "execute_command":
		command = true
	}
	if value, ok := input["command"].(string); ok {
		subject, command = value, true
	} else if value, ok := record["command"].(string); ok {
		subject, command = value, true
	} else if tool == "ExitPlanMode" && input != nil {
		subject, _ = input["plan"].(string)
	} else if preview != "" {
		subject = preview
		if tool != "" && !command {
			subject = tool + "\n" + preview
		}
	} else if raw == nil {
		// Legacy, display-input and ACP proxies use different command fields.
		if value, ok := ctx["command"].(string); ok {
			subject, command = value, true
		} else if display, _ := ctx["input"].(map[string]any); display["kind"] == "command" {
			subject = displayCommand(display)
			command = subject != ""
		} else if call, _ := ctx["toolCall"].(map[string]any); call["kind"] == "execute" {
			if id, _ := call["toolCallId"].(string); strings.TrimSpace(id) != "" {
				args, _ := call["rawInput"].(map[string]any)
				subject = displayCommand(args)
				command = subject != ""
			}
		}
	}
	if category == "other" && (command || ctx["category"] == "command" || d.Presentation.Kind == "command") {
		category = "command"
	}
	return category, proxy.RedactApprovalText(subject), tool
}

func displayCommand(input map[string]any) string {
	var command string
	for _, key := range []string{"CommandLine", "command_line", "command", "cmd"} {
		if value, supplied := input[key]; supplied {
			s, ok := value.(string)
			if !ok || strings.TrimSpace(s) == "" || len(s) > 4096 || strings.ContainsFunc(s, unsafeDisplayRune) ||
				(command != "" && command != s) {
				return ""
			}
			command = s
		}
	}
	return command
}

func unsafeDisplayRune(r rune) bool {
	return r == 0 || r == 0x1b || (r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069)
}
