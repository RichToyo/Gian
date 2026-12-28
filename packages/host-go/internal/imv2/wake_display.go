package imv2

import (
	"path/filepath"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// Use the message as sent, not the local prompt with cache paths and pasted
// text instructions. Only the local suffix can contain private folder refs.
func wakeDisplayText(msg contract.Message, promptBody string) string {
	body := msg.Body
	suffix := strings.TrimPrefix(promptBody, body)
	if body == "[Attachment]" {
		body = ""
	}
	var lines []string
	if strings.TrimSpace(body) != "" {
		lines = append(lines, body)
	}
	for _, line := range strings.Split(strings.TrimPrefix(suffix, "\n"), "\n") {
		if !strings.HasPrefix(line, "[Folder: ") {
			break
		}
		path, err := strconv.Unquote(strings.TrimSuffix(strings.TrimPrefix(line, "[Folder: "), "]"))
		if err == nil {
			lines = append(lines, "Folder: "+filepath.Base(path))
		}
	}
	for _, ref := range msg.Attachments {
		name := filepath.Base(strings.ReplaceAll(ref.Name, "\\", "/"))
		if name == "." || name == "/" || name == ".." {
			lines = append(lines, "Attachment")
		} else {
			lines = append(lines, "Attachment: "+name)
		}
	}
	if len(lines) == 0 {
		lines = append(lines, "Attachment")
	}
	return strings.Join(lines, "\n")
}
