package session

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"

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
		display, _ := ctx["input"].(map[string]any)
		if value := displayCommand(ctx); value != "" {
			subject, command = value, true
		} else if value := displayCommand(display); value != "" {
			subject, command = value, true
		} else if path := displayFile(ctx, display); path != "" {
			subject = path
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
	if category == "command" {
		// Diagnostic redaction strips ASCII controls. Make these visible
		// before redaction, and only truncate after credentials are removed.
		subject = strings.NewReplacer("\x00", "<U+0000>", "\x1b", "<U+001B>").Replace(subject)
		subject = commandPreview(proxy.RedactApprovalText(subject))
	} else {
		subject = proxy.RedactApprovalText(subject)
	}
	return category, subject, tool
}

func displayFile(fields ...map[string]any) string {
	for _, input := range fields {
		for _, key := range []string{"filePath", "file_path", "path"} {
			if file, ok := input[key].(string); ok && len(file) <= 4096 && !strings.ContainsFunc(file, unsafeDisplayRune) && strings.TrimSpace(file) != "" {
				return file
			}
		}
	}
	return ""
}

func displayCommand(input map[string]any) string {
	var command string
	for _, key := range []string{"CommandLine", "commandLine", "command_line", "command", "cmd"} {
		if value, supplied := input[key]; supplied {
			s, ok := value.(string)
			if !ok || strings.TrimSpace(s) == "" ||
				(command != "" && command != s) {
				return ""
			}
			command = s
		}
	}
	return command
}

func unsafeDisplayRune(r rune) bool {
	return unicode.Is(unicode.Cf, r) || (unicode.IsControl(r) && r != '\n' && r != '\t') || r == 0x2028 || r == 0x2029
}

// Bound the redacted display, keeping each rune and escape intact. Count
// omitted bytes in the redacted command, before control characters expand.
func commandPreview(command string) string {
	const limit = 4096
	var b strings.Builder
	cut, kept := 0, 0
	for i, r := range command {
		if b.Len() <= limit-40 {
			cut, kept = i, b.Len()
		}
		if unsafeDisplayRune(r) {
			fmt.Fprintf(&b, "<U+%04X>", r)
		} else {
			b.WriteRune(r)
		}
		if b.Len() > limit {
			return b.String()[:kept] + fmt.Sprintf(" ... [%d bytes omitted]", len(command)-cut)
		}
	}
	return b.String()
}
