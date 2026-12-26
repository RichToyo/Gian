package slackbridge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"html"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// A request can fail after Slack acted on it: the connection drops, the
// answer times out, Slack answers with a server error. Before such a message
// is sent again, the bridge looks for it in the channel or thread, with the
// history access every bot app already has. It recognizes the message by, in
// this order: its files, the key in its metadata, or its author and text. Only
// messages that aren't known to be another one count, and a channel's messages
// are sent one after the other, so two equal texts can't be confused.
//
// If the lookup itself is refused, the message is sent once more without it: a
// reply that may appear twice is better than one that may be missing. A second
// unclear result then ends the attempts.

// outboundClockSkew covers a local clock that differs from Slack's.
const outboundClockSkew = 10 * time.Minute

// outboundKey identifies a message without giving away its local ID.
func outboundKey(messageID string) string {
	sum := sha256.Sum256([]byte("gian-slack-message:" + messageID))
	return hex.EncodeToString(sum[:12])
}

var (
	reFingerprintEntity    = regexp.MustCompile(`<([^<>|]*)(?:\|([^<>]*))?>`)
	reFingerprintShortcode = regexp.MustCompile(`:[a-z0-9_+'-]+:`)
	reFingerprintScheme    = regexp.MustCompile(`https?://|mailto:`)
)

// textFingerprint reduces a message text to what survives Slack's own
// rewriting of links, emoji and escapes, and hashes it.
func textFingerprint(text string) string {
	text = strings.ToLower(html.UnescapeString(text))
	text = reFingerprintEntity.ReplaceAllStringFunc(text, func(entity string) string {
		parts := reFingerprintEntity.FindStringSubmatch(entity)
		if parts[2] != "" && !strings.ContainsAny(parts[1][:min(1, len(parts[1]))], "@#!") {
			return parts[2]
		}
		return parts[1]
	})
	text = reFingerprintShortcode.ReplaceAllString(text, "")
	text = reFingerprintScheme.ReplaceAllString(text, "")
	var kept strings.Builder
	count := 0
	for _, r := range text {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			kept.WriteRune(r)
			if count++; count == 400 {
				break
			}
		}
	}
	sum := sha256.Sum256([]byte(kept.String()))
	return hex.EncodeToString(sum[:12])
}

// isOutbound reports whether a Slack message is the one that the last request
// of this event tried to post.
func (m *Manager) isOutbound(s sendState, ev SlackEvent) bool {
	if len(s.Files) > 0 {
		return slices.ContainsFunc(ev.Files, func(f SlackFile) bool { return slices.Contains(s.Files, f.ID) })
	}
	if ev.Metadata != nil && ev.Metadata.EventType == outboundMetadataType && ev.Metadata.EventPayload.Key != "" {
		return ev.Metadata.EventPayload.Key == outboundKey(s.Message)
	}
	thread := ev.ThreadTS
	if thread == ev.TS {
		thread = ""
	}
	return thread == s.Thread && m.isBridgeAuthor(ev) && textFingerprint(ev.Text) == s.Text
}

// isBridgeAuthor reports whether the bridge posts as this Slack sender.
func (m *Manager) isBridgeAuthor(ev SlackEvent) bool {
	if ev.User != "" && ev.User == m.ownerSlackUserID() {
		return true
	}
	m.mu.RLock()
	own := []string{m.primaryBotUserID, m.primaryBotID}
	m.mu.RUnlock()
	for _, app := range m.botAppConfigs() {
		own = append(own, app.SlackBotUserID, app.SlackBotID)
	}
	own = slices.DeleteFunc(own, func(id string) bool { return id == "" })
	if len(own) == 0 {
		return ev.BotID != ""
	}
	return slices.Contains(own, ev.User) || slices.Contains(own, ev.BotID)
}

// alreadyKnown reports whether a Slack message can't be the one that this
// request posted: it belongs to another message of ours, or it was imported
// before the request. A later import may be a copy of our own message.
func (m *Manager) alreadyKnown(ts string, s sendState) (known, copied bool, err error) {
	mapping, ok, err := m.store.GetMessageBySlackTS(s.Channel, ts)
	if err != nil || !ok || mapping.GianMsgID == s.Message {
		return false, false, err
	}
	imported, err := time.Parse(time.RFC3339Nano, mapping.CreatedAt)
	if mapping.Origin == OriginGian || (err == nil && imported.UnixMilli() < s.Since) {
		return true, false, nil
	}
	return false, true, nil
}

// findOutbound looks for the message of an unclear request in Slack.
func (m *Manager) findOutbound(ctx context.Context, s sendState, readers []*SlackClient) (SlackEvent, bool, error) {
	q := url.Values{
		"channel": {s.Channel}, "limit": {"100"}, "inclusive": {"true"}, "include_all_metadata": {"true"},
		"oldest": {slackSeconds(time.UnixMilli(s.Since).Add(-outboundClockSkew))},
		"latest": {slackSeconds(time.UnixMilli(s.Until).Add(outboundClockSkew))},
	}
	method := "conversations.history"
	if s.Thread != "" {
		method = "conversations.replies"
		q.Set("ts", s.Thread)
	}
	var err error
	for _, reader := range readers {
		var found SlackEvent
		var ok bool
		found, ok, err = m.searchTimeline(ctx, reader, method, q, s)
		if err == nil || m.judge(err).kind != verdictRefused {
			return found, ok, err
		}
	}
	if err == nil {
		err = errNoSlackApp
	}
	return SlackEvent{}, false, err
}

func (m *Manager) searchTimeline(ctx context.Context, reader *SlackClient, method string, q url.Values, s sendState) (SlackEvent, bool, error) {
	q.Del("cursor")
	for page := 0; page < 10; page++ {
		var out struct {
			Messages []SlackEvent `json:"messages"`
			Metadata pageMetadata `json:"response_metadata"`
		}
		if err := reader.callGet(ctx, method, reader.botToken, q, &out); err != nil {
			return SlackEvent{}, false, err
		}
		for _, ev := range out.Messages {
			if ev.TS == "" || !m.isOutbound(s, ev) {
				continue
			}
			known, _, err := m.alreadyKnown(ev.TS, s)
			if err != nil {
				return SlackEvent{}, false, err
			}
			if !known {
				return ev, true, nil
			}
		}
		if out.Metadata.Next == "" {
			break
		}
		q.Set("cursor", out.Metadata.Next)
	}
	return SlackEvent{}, false, nil
}

func slackSeconds(t time.Time) string { return strconv.FormatInt(t.Unix(), 10) + ".000000" }

// timelineReaders lists the apps that can read a channel's history.
func (m *Manager) timelineReaders(channel, senderID string) []*SlackClient {
	var readers []*SlackClient
	add := func(client *SlackClient) {
		if client.HasBotToken() && !slices.Contains(readers, client) {
			readers = append(readers, client)
		}
	}
	if app := m.botAppByDMChannel(channel); app != nil {
		add(app.client)
		return readers
	}
	client, _ := m.channelClient(channel)
	add(client)
	if app := m.botAppByMemberOrBotID(senderID); app != nil {
		add(app.client)
	}
	add(m.primaryClient())
	return readers
}

// confirm settles an unclear request of an earlier attempt. It returns the
// Slack message if there is one. Without one, the request may be sent again.
func (m *Manager) confirm(ctx context.Context, d *delivery, msg c.Message) (SlackEvent, bool, error) {
	s := &d.event.State
	found, ok, err := m.findOutbound(ctx, *s, m.timelineReaders(s.Channel, msg.Sender.ID))
	if err != nil {
		if ctx.Err() != nil || m.judge(err).kind != verdictRefused {
			return found, false, notShown(err)
		}
		if s.Blind > 0 {
			return found, false, errUnconfirmed
		}
		s.Blind++
		m.logger.Warn("slackbridge can't look up an unconfirmed message, sending it once more", "message", s.Message, "code", ClassifyErrorCode(err))
	}
	if !ok {
		s.Unclear = false
	}
	return found, ok, nil
}

// mapOutbound stores the Slack message that an unclear request turned out to
// have posted. If it was imported from Slack in the meantime, that copy keeps
// the mapping, and there is nothing left to send.
func (m *Manager) mapOutbound(s sendState, msg c.Message, ts string) (copied bool, err error) {
	if _, copied, err = m.alreadyKnown(ts, s); err != nil || copied {
		return copied, err
	}
	// The text went out as it was then. A later edit still has to follow.
	body := msg.Body
	if msg.EditedAt != nil && msg.EditedAt.UnixMilli() >= s.Since {
		body = ""
	}
	return false, m.store.PutMessageMap(MessageMapping{
		GianMsgID: msg.ID, GianConvID: msg.ConversationID, GianRootID: msg.RootID,
		SlackChannelID: s.Channel, SlackTS: ts, SlackThreadTS: s.Thread,
		Origin: OriginGian, SlackTokenKind: s.Kind, LastBody: body,
	})
}

// confirmDeleted handles a message that was deleted while its result was
// unclear: if Slack has it, the deletion that follows must find it.
func (m *Manager) confirmDeleted(ctx context.Context, d *delivery, msg c.Message) error {
	s := d.event.State
	if !s.Unclear || s.Message != msg.ID || s.Part != "" {
		return nil
	}
	mu := m.channelLock(s.Channel)
	mu.Lock()
	defer mu.Unlock()
	found, ok, err := m.confirm(ctx, d, msg)
	if errors.Is(err, errUnconfirmed) || (err == nil && !ok) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = m.mapOutbound(s, msg, found.TS)
	return err
}

// adoptOutbound recognizes Slack's own event for a message whose request had no
// clear result. Without this, the message would be imported as a new one.
// Caller must not hold the channel lock.
func (m *Manager) adoptOutbound(ctx context.Context, ev SlackEvent) (bool, error) {
	if ev.Channel == "" || ev.TS == "" || !supportedMessage(ev.Subtype) {
		return false, nil
	}
	if _, ok, err := m.store.UnclearOutbound(ev.Channel); err != nil || !ok {
		return false, err
	}
	mu := m.channelLock(ev.Channel)
	mu.Lock()
	defer mu.Unlock()
	// Read again under the lock: a running attempt may have settled it.
	e, ok, err := m.store.UnclearOutbound(ev.Channel)
	if err != nil || !ok || !m.isOutbound(e.State, ev) {
		return false, err
	}
	if _, mapped, err := m.store.GetMessageBySlackTS(ev.Channel, ev.TS); err != nil || mapped {
		return false, err
	}
	s := e.State
	for _, file := range s.Files {
		if err := m.store.recordUpload(ev.Channel, file); err != nil {
			return false, err
		}
	}
	// A message with several parts keeps the mapping of its first one.
	if _, mapped, err := m.store.GetMessageByGianIDInChannel(s.Message, ev.Channel); err != nil {
		return false, err
	} else if !mapped {
		msg, err := m.host.LocalClient().GetMessage(ctx, e.ConversationID, s.Message)
		if err != nil {
			return false, err
		}
		if _, err := m.mapOutbound(s, msg, ev.TS); err != nil {
			return false, err
		}
	}
	m.retryConversation(e.ConversationID)
	return true, nil
}

// resolveShare returns a mapping's Slack timestamp. A message that was sent as
// a file only gets it from a later event; if that got lost, history has it.
func (m *Manager) resolveShare(ctx context.Context, d *delivery, mapping *MessageMapping) error {
	if mapping.SlackTS != "" {
		return nil
	}
	if d == nil {
		return errWaitingForShare
	}
	file, err := m.store.PendingShare(mapping.GianMsgID, mapping.SlackChannelID)
	if err != nil || file == "" {
		return errors.Join(errWaitingForShare, err)
	}
	created, err := time.Parse(time.RFC3339Nano, mapping.CreatedAt)
	if err != nil {
		return errWaitingForShare
	}
	s := sendState{Message: mapping.GianMsgID, Channel: mapping.SlackChannelID, Thread: mapping.SlackThreadTS,
		Files: []string{file}, Since: created.UnixMilli(), Until: created.UnixMilli()}
	found, ok, err := m.findOutbound(ctx, s, m.timelineReaders(mapping.SlackChannelID, ""))
	if err != nil && m.judge(err).kind != verdictRefused {
		return notShown(err)
	}
	if err != nil || !ok {
		return errWaitingForShare
	}
	found.Channel = mapping.SlackChannelID
	if _, err := m.store.resolveFileShare(found); err != nil {
		return err
	}
	mapping.SlackTS = found.TS
	return nil
}
