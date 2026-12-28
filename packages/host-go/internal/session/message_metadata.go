package session

import (
	"context"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

type imAttachmentsKey string

type imAttachments struct {
	ConversationID string            `json:"conversation_id"`
	Refs           map[string]string `json:"refs"`
}

// WithIMAttachments binds only files materialized by the IM wake, before
// composer items are added. Carry the original IDs separately: cache names
// are lossy, and the provider only needs the local path.
func WithIMAttachments(ctx context.Context, deliveryID, conversationID string, items []map[string]any) context.Context {
	if deliveryID == "" || !validIMSegment(conversationID) {
		return ctx
	}
	refs := make(map[string]string)
	for _, item := range items {
		path, _ := item["path"].(string)
		ref, _ := item["ref"].(string)
		if path != "" && validIMSegment(ref) {
			refs[path] = ref
		}
	}
	if len(refs) == 0 {
		return ctx
	}
	return context.WithValue(ctx, imAttachmentsKey(deliveryID), &imAttachments{conversationID, refs})
}

func validIMSegment(s string) bool {
	return s != "" && s != "." && s != ".." && strings.TrimSpace(s) == s &&
		!strings.ContainsAny(s, `/\`) && strings.IndexFunc(s, unicode.IsControl) < 0
}

func imFilesFor(ctx context.Context, deliveryID string) *imAttachments {
	files, _ := ctx.Value(imAttachmentsKey(deliveryID)).(*imAttachments)
	return files
}

func imAttachmentURL(conversationID, ref string) string {
	return "/api/pa/channels/" + url.PathEscape(conversationID) + "/attachments/" + url.PathEscape(ref)
}

// Older Host events only retained the cache path. Repair the known local
// SDK format (16 random bytes in hex) only for a confirmed wake delivery.
var legacyWakeFile = regexp.MustCompile(`/im-v2-attachments/wake-cache/([A-Za-z0-9_.-]+)/([0-9a-f]{32})-[A-Za-z0-9_.-]+$`)

func (s *EventStore) repairStoredIMAttachments(ctx context.Context, rec EventRecord) {
	if rec.Type != "user_message" && rec.Type != "user.steer" {
		return
	}
	files, _ := rec.Data["attachments"].([]any)
	deliveryID, _ := rec.Data["delivery_id"].(string)
	if len(files) == 0 || deliveryID == "" {
		return
	}
	prefix := "/api/sessions/" + url.PathEscape(rec.SessionID) + "/attachments/"
	var byURL map[string]map[string]any
	for _, entry := range files {
		file, _ := entry.(map[string]any)
		rawURL, _ := file["url"].(string)
		if strings.HasPrefix(rawURL, prefix) {
			if byURL == nil {
				byURL = make(map[string]map[string]any)
			}
			byURL[rawURL] = file
		}
	}
	if len(byURL) == 0 {
		return
	}
	input, _ := rec.Data["input"].([]any)
	var conversation string
	for _, raw := range input {
		item, _ := raw.(map[string]any)
		if item["type"] != "localFile" && item["type"] != "localImage" {
			continue
		}
		path, _ := item["path"].(string)
		match := legacyWakeFile.FindStringSubmatch(filepath.ToSlash(path))
		if match == nil || !filepath.IsAbs(path) || filepath.Clean(path) != path {
			continue
		}
		file := byURL[prefix+url.PathEscape(filepath.Base(path))]
		if file == nil {
			continue
		}
		if conversation == "" {
			err := s.db.Reader().QueryRowContext(ctx, `
				SELECT w.conversation_id FROM im_wakes w JOIN pa_bots b ON b.id = w.bot_id
				WHERE w.delivery_id = ? AND b.session_id = ?`, deliveryID, rec.SessionID).Scan(&conversation)
			if err != nil || !validIMSegment(conversation) {
				return
			}
		}
		if conversation == match[1] {
			file["url"] = imAttachmentURL(conversation, match[2])
		}
	}
}

// The browser consumes MessageAttachment, not the provider's local path.
func addMessageMetadata(data map[string]any, sessionID, sendID string, items []proxy.InputItem, files *imAttachments) {
	if sendID != "" {
		data["send_id"] = sendID
	}
	var attachments []map[string]any
	for _, item := range items {
		if item.Type != "localFile" && item.Type != "localImage" {
			continue
		}
		filename, err := sanitizeAttachmentFilename(item.Path)
		if err != nil {
			continue
		}
		name, mime := item.Name, item.MIME
		if name == "" {
			name = filename
		}
		if mime == "" {
			switch ext := strings.ToLower(filepath.Ext(filename)); ext {
			case ".jpeg", ".jpg":
				mime = "image/jpeg"
			case ".png", ".gif", ".webp":
				mime = "image/" + ext[1:]
			default:
				mime = "application/octet-stream"
			}
		}
		rawURL := "/api/sessions/" + url.PathEscape(sessionID) + "/attachments/" + url.PathEscape(filename)
		if files != nil && validIMSegment(files.ConversationID) && validIMSegment(files.Refs[item.Path]) {
			rawURL = imAttachmentURL(files.ConversationID, files.Refs[item.Path])
		}
		a := map[string]any{"name": name, "mime": mime, "url": rawURL}
		if item.Size > 0 {
			a["size"] = item.Size
		}
		attachments = append(attachments, a)
	}
	if len(attachments) > 0 {
		data["attachments"] = attachments
	}
}
