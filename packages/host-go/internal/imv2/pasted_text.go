package imv2

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const (
	// maxWakeInlinePasteBytes caps total pasted text inlined into a single bot wake
	// envelope so large pastes do not blow up wake prompts while still materializing
	// the full attachment file to disk (matches @gian/shared MAX_PASTED_TEXT_BYTES).
	maxWakeInlinePasteBytes = 64 * 1024

	// maxReadInlinePasteBytes caps pasted text inlined per message in im.messages.read.
	maxReadInlinePasteBytes = 64 * 1024

	// maxReadTotalPasteBytes caps total pasted text inlined across one im.messages.read page.
	maxReadTotalPasteBytes = 512 * 1024
)

var pastedTextAttachmentNameRe = regexp.MustCompile(`^pasted-text-\d+\.txt$`)

func isPastedTextAttachment(att contract.AttachmentRef) bool {
	name := filepath.Base(strings.ReplaceAll(strings.TrimSpace(att.Name), "\\", "/"))
	if !pastedTextAttachmentNameRe.MatchString(name) {
		return false
	}
	ct := strings.ToLower(strings.TrimSpace(att.ContentType))
	return ct == "" || strings.HasPrefix(ct, "text/plain") || ct == "application/octet-stream"
}

func nextPastedTextFilename(used map[string]bool, counter *int) string {
	for {
		*counter++
		cand := fmt.Sprintf("pasted-text-%d.txt", *counter)
		if !used[cand] {
			used[cand] = true
			return cand
		}
	}
}

func truncateUTF8Bytes(data []byte, maxBytes int) string {
	if maxBytes <= 0 || len(data) == 0 {
		return ""
	}
	if len(data) <= maxBytes {
		return string(data)
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(data[cut]) {
		cut--
	}
	return string(data[:cut])
}

func isValidPastedTextPayload(text string) bool {
	return text != "" && utf8.ValidString(text) && !strings.ContainsRune(text, 0)
}

func formatPastedTextNote(displayName, text, localPath string, truncated bool, totalBytes int64) string {
	var header string
	if truncated {
		if totalBytes > int64(len(text)) {
			if localPath != "" {
				header = fmt.Sprintf("[Pasted text: %s (truncated to %d of %d bytes; full file at %s)]", displayName, len(text), totalBytes, localPath)
			} else {
				header = fmt.Sprintf("[Pasted text: %s (truncated to %d of %d bytes)]", displayName, len(text), totalBytes)
			}
		} else if localPath != "" {
			header = fmt.Sprintf("[Pasted text: %s (truncated to %d bytes; full file at %s)]", displayName, len(text), localPath)
		} else {
			header = fmt.Sprintf("[Pasted text: %s (truncated to %d bytes)]", displayName, len(text))
		}
	} else if localPath != "" {
		header = fmt.Sprintf("[Pasted text: %s (%s)]", displayName, localPath)
	} else {
		header = fmt.Sprintf("[Pasted text: %s]", displayName)
	}
	return header + "\n" + text + "\n[/Pasted text]"
}

func (r *Runtime) uploadAttachmentBytes(ctx context.Context, channelID, filename string, data []byte, contentType string) (contract.AttachmentRef, error) {
	if len(data) == 0 {
		return contract.AttachmentRef{}, fmt.Errorf("%w: attachment content is empty", pa.ErrInvalidArgument)
	}
	if int64(len(data)) > maxV2AttachmentBytes {
		return contract.AttachmentRef{}, fmt.Errorf("%w: attachment exceeds 25 MiB limit", pa.ErrInvalidArgument)
	}
	cleanName := filepath.Base(strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/"))
	if cleanName == "" || cleanName == "." || cleanName == ".." {
		cleanName = "pasted-text-1.txt"
	}
	ref, err := r.Client().UploadAttachment(ctx, channelID, cleanName, bytes.NewReader(data))
	if err != nil {
		return contract.AttachmentRef{}, mapSDKErrorToPA(err)
	}
	if strings.TrimSpace(ref.Name) == "" {
		ref.Name = cleanName
	}
	if ref.Size <= 0 {
		ref.Size = int64(len(data))
	}
	ct := strings.TrimSpace(ref.ContentType)
	if ct == "" || strings.EqualFold(ct, "application/octet-stream") {
		if strings.TrimSpace(contentType) != "" {
			ref.ContentType = strings.TrimSpace(contentType)
		} else {
			head := data
			if len(head) > 512 {
				head = head[:512]
			}
			ref.ContentType = detectAttachmentMIME(cleanName, head)
		}
	}
	return ref, nil
}

func (r *Runtime) downloadPastedTextPrefix(ctx context.Context, botMemberID, convID, attID string, maxRead int) ([]byte, error) {
	if maxRead <= 0 {
		return nil, nil
	}
	snap := r.snapshot()
	if snap.client == nil {
		return nil, errors.New("imv2 client unavailable")
	}
	dlCtx, cancel := context.WithTimeout(ctx, wakeAttachmentTimeout)
	defer cancel()

	var rc io.ReadCloser
	var err error
	if strings.TrimSpace(botMemberID) != "" {
		_, rc, err = snap.client.DownloadAttachment(sdk.WithAsBot(dlCtx, botMemberID), convID, attID)
		if err != nil && rc != nil {
			_ = rc.Close()
			rc = nil
		}
	}
	if rc == nil || err != nil {
		_, rc, err = snap.client.DownloadAttachment(dlCtx, convID, attID)
	}
	if err != nil || rc == nil {
		if rc != nil {
			_ = rc.Close()
		}
		if err == nil {
			err = errors.New("empty attachment stream")
		}
		return nil, err
	}
	defer func() { _ = rc.Close() }()

	return io.ReadAll(io.LimitReader(rc, int64(maxRead)))
}
