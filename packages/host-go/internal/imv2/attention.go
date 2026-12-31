package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// AttentionOptions is what telling the owner about messages needs from the rest of the Host.
type AttentionOptions struct {
	// Preferences are the choices in Settings > Notifications.
	Preferences func(context.Context) storage.NotificationPreferences
	// Mirrored tells whether a conversation is a channel mirrored from Slack, and since when.
	Mirrored func(ctx context.Context, conversationID string) (since time.Time, yes bool)
	Notify   func(ws.MessageAttentionMessage)
	// Withdraw takes notifications away, see withdrawRead.
	Withdraw func([]ws.AttentionControlItem)
	Now      func() time.Time
}

const (
	messageDirect  = "direct_message"
	messageMention = "mention"
	messageReply   = "thread_reply"
	messagePlain   = "channel_message"

	levelAll      = "all"
	levelMentions = "mentions"
	levelNone     = "none"

	// A message that arrives later than this after it was written is history.
	notifyWithin = 5 * time.Minute
	// How many of the last messages are remembered as told.
	toldMax = 1000

	attentionFromKey     = "attention_from"
	attentionLevelPrefix = "attention_level:"
	attentionAnswers     = "attention_answers:"
)

// attention decides which messages reach the owner: as a notification, and as a number that is the
// same on the conversation's row, on the rail and on the Dock. Each message is in one class only: in
// a direct message all that others write, elsewhere a mention of the owner, or another reply in a
// thread the owner takes part in. Everything else in a channel only makes its row bold.
type attention struct {
	rt  *Runtime
	opt AttentionOptions

	mu     sync.Mutex
	ready  bool
	from   int64 // what was there at the first start of a version with this never counts
	start  int64 // the newest message at this start
	levels map[string]string
	convs  map[string]*addressed
	// Answers to the owner in a channel itself, not in a thread: nothing in the message says so.
	answers map[string]*ownerAnswers
	seen    map[string]int64 // conversation -> how far it was read when that was last announced
	told    map[string]bool
	toldIDs []string

	// Apart from mu, because a change can be announced from anywhere.
	dirtyMu sync.Mutex
	dirty   map[string]bool // conversations to count again, "" for all
}

// addressed are the messages to the owner in one conversation that aren't read.
type addressed struct {
	through  int64
	follows  map[string]bool // threads the owner chose to follow, or (false) not to
	own      map[string]bool // threads the owner started, wrote in or was mentioned in
	messages []addressedMessage
	count    *storage.BadgeConversation // nil: something changed since
}

type addressedMessage struct {
	seq      int64
	root     string
	timeline bool // also in the conversation itself
	class    string
}

func (m addressedMessage) ref(conv string) string { return ws.MessageRefID(conv, m.root) }

type ownerAnswers struct {
	through int64
	seqs    []int64
}

func newAttention(rt *Runtime, opt *AttentionOptions) *attention {
	if opt == nil {
		return nil
	}
	a := &attention{rt: rt, opt: *opt, convs: map[string]*addressed{}, answers: map[string]*ownerAnswers{}, seen: map[string]int64{}, told: map[string]bool{}, dirty: map[string]bool{}}
	if a.opt.Now == nil {
		a.opt.Now = time.Now
	}
	return a
}

func (a *attention) open(ctx context.Context) {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.begin(ctx); err != nil {
		a.rt.logger.Warn("imv2 what notifies could not be read; trying again later", "error", sanitizeErr(err))
	}
}

// begin reads what is stored. At the first start of a version with this it draws the line: messages
// that were there before never count, so nobody finds a hundred on the Dock after an update.
func (a *attention) begin(ctx context.Context) error {
	if a.ready {
		return nil
	}
	snap := a.rt.snapshot()
	if snap.client == nil || snap.state == nil {
		return errors.New("no conversations to count")
	}
	latest, err := snap.client.LatestSeq(ctx, snap.companyID)
	if err != nil {
		return err
	}
	text, found, err := snap.state.get(ctx, attentionFromKey)
	if err != nil {
		return err
	}
	from, bad := strconv.ParseInt(text, 10, 64)
	if !found || bad != nil || from > latest { // later than the newest: another database
		from = latest
		if err := snap.state.set(ctx, attentionFromKey, strconv.FormatInt(from, 10)); err != nil {
			return err
		}
	}
	levels, err := snap.state.withPrefix(ctx, attentionLevelPrefix)
	if err != nil {
		return err
	}
	a.from, a.start, a.levels, a.ready = from, latest, levels, true
	return nil
}

func validLevel(level string) bool {
	return level == levelAll || level == levelMentions || level == levelNone
}

// quietMessage tells by its ID whether a message is a receipt or was brought in by the import.
func quietMessage(clientMsgID string) bool {
	return strings.HasPrefix(clientMsgID, "v1:") || strings.HasPrefix(clientMsgID, "pa1:") && strings.HasSuffix(clientMsgID, ":ack")
}

// firstWritten is when somebody wrote a message. One from Slack can come much later than that.
func firstWritten(msg contract.Message) time.Time {
	id, slack := strings.CutPrefix(msg.ClientMsgID, "slk-")
	if at, ok := parseSlackTSString(id[strings.LastIndexByte(id, '-')+1:]); slack && ok && at.Before(msg.CreatedAt) {
		return at
	}
	return msg.CreatedAt
}

// missed tells of a message from Slack's history whether it was written when the channel was mirrored
// already, so that it only comes this way because the Mac was asleep. It counts, but doesn't notify.
func (a *attention) missed(ctx context.Context, conv, clientMsgID string) bool {
	at, ok := parseSlackBackfillClientMsgID(clientMsgID)
	if !ok || a.opt.Mirrored == nil {
		return false
	}
	since, mirrored := a.opt.Mirrored(ctx, conv)
	return mirrored && at.After(since)
}

// scan brings what is known about a conversation up to its newest message. a.mu is held.
func (a *attention) scan(ctx context.Context, conv contract.Conversation) (*addressed, error) {
	if err := a.begin(ctx); err != nil {
		return nil, err
	}
	snap := a.rt.snapshot()
	h := a.rt.historyOf(ctx, snap.client, conv.ID)
	if h == nil {
		return nil, errors.New("this conversation can't be read in parts")
	}
	c := a.convs[conv.ID]
	var read map[string]int64 // only for the first look: later ones go through few messages
	if c == nil {
		c = &addressed{through: a.from, own: map[string]bool{}, follows: map[string]bool{}}
		follows, err := snap.client.ListThreadFollows(ctx, conv.ID, snap.owner.ID)
		if err != nil {
			return nil, err
		}
		for _, f := range follows {
			c.follows[f.RootID] = f.Following
		}
		unfollowed, err := snap.state.ListThreadUnfollowed(ctx, conv.ID)
		if err != nil {
			return nil, err
		}
		for root := range unfollowed {
			c.follows[root] = false
		}
		if read, err = h.cursors(ctx, conv.ID, snap.owner.ID); err != nil {
			return nil, err
		}
	}
	for {
		page, err := h.after(ctx, conv.ID, c.through)
		if err != nil {
			return nil, err
		}
		for _, m := range page {
			c.through = m.seq
			class, err := a.classify(ctx, snap, h, conv, c, m)
			if err != nil {
				return nil, err
			}
			if class != "" && strings.HasPrefix(m.clientMsgID, "slk-history-") && !a.missed(ctx, conv.ID, m.clientMsgID) {
				class = ""
			}
			found := addressedMessage{seq: m.seq, root: m.root, timeline: m.root == "" || m.alsoSend, class: class}
			if class == "" || found.timeline && m.seq <= read[""] || m.root != "" && m.seq <= read[m.root] {
				continue
			}
			c.messages, c.count = append(c.messages, found), nil
		}
		if len(page) < h.chunk {
			break
		}
	}
	a.convs[conv.ID] = c
	return c, nil
}

func (a *attention) classify(ctx context.Context, snap runtimeSnapshot, h *messageHistory, conv contract.Conversation, c *addressed, m scannedMessage) (string, error) {
	if m.deleted {
		return "", nil
	}
	thread := m.root
	if thread == "" {
		thread = m.id
	}
	if a.rt.isOwnerMemberID(m.sender) {
		c.own[thread] = true
		return "", nil
	}
	named := slices.ContainsFunc(m.mentions, func(who contract.Actor) bool { return a.rt.isOwnerMemberID(who.ID) })
	if named {
		c.own[thread] = true
	}
	following, chosen := c.follows[m.root]
	switch {
	case quietMessage(m.clientMsgID):
		return "", nil
	case conv.Kind == contract.DM:
		if chosen && !following {
			return "", nil
		}
		return messageDirect, nil
	case named || !strings.HasPrefix(m.clientMsgID, "slk-") && a.namesOwner(m.body, snap):
		return messageMention, nil
	case m.root == "":
		if yes, err := a.isAnswer(ctx, snap, h, conv.ID, m); err != nil || !yes {
			return "", err
		}
		return messageReply, nil
	case chosen:
		if !following {
			return "", nil
		}
		return messageReply, nil
	}
	own, known := c.own[m.root]
	if !known {
		var err error
		if own, err = h.takesPart(ctx, conv.ID, m.root, m.seq, a.rt.isOwnerMemberID); err != nil {
			return "", err
		}
		c.own[m.root] = own
	}
	if own {
		return messageReply, nil
	}
	return "", nil
}

// namesOwner is for a bot that writes the name instead of a mention.
func (a *attention) namesOwner(body string, snap runtimeSnapshot) bool {
	return strings.Contains(body, "@") && (hasPlainTextMention(body, "owner") ||
		hasPlainTextMention(body, snap.displayName) || hasPlainTextMention(body, snap.handle))
}

// isAnswer tells whether a bot answers the owner with this message in a channel itself. While it is
// new, the bot's receipts say whom it works for. That is stored, for the next start.
func (a *attention) isAnswer(ctx context.Context, snap runtimeSnapshot, h *messageHistory, conv string, m scannedMessage) (bool, error) {
	known := a.answers[conv]
	if known == nil {
		known = &ownerAnswers{through: a.start}
		text, found, err := snap.state.get(ctx, attentionAnswers+conv)
		if err != nil {
			return false, err
		}
		if found {
			_ = json.Unmarshal([]byte(text), &known.seqs)
		}
		a.answers[conv] = known
	}
	if m.seq <= known.through {
		return slices.Contains(known.seqs, m.seq), nil
	}
	yes, err := a.rt.answersOwner(ctx, h, conv, m)
	if err != nil {
		return false, err
	}
	known.through = m.seq
	if !yes {
		return false, nil
	}
	read := a.rt.resolveOwnerReadSeq(ctx, snap, conv)
	known.seqs = append(slices.DeleteFunc(known.seqs, func(seq int64) bool { return seq <= read }), m.seq)
	text, err := json.Marshal(known.seqs)
	if err != nil {
		return false, err
	}
	return true, snap.state.set(ctx, attentionAnswers+conv, string(text))
}

// answersOwner looks for the message a bot is answering in a channel itself: the newest one it has a
// receipt for. An answer the Host posts for it can come when the receipt is final already.
func (r *Runtime) answersOwner(ctx context.Context, h *messageHistory, conv string, m scannedMessage) (bool, error) {
	posted := strings.HasPrefix(m.clientMsgID, "turn-reply-") || strings.HasPrefix(m.clientMsgID, "pa1:")
	var asked []string
	r.mu.RLock()
	for _, rec := range r.receipts[conv] {
		final := rec.Phase != nil && (*rec.Phase == im.PhaseDone || *rec.Phase == im.PhaseFailed)
		if rec.BotMemberID == m.sender && (posted || !final) {
			asked = append(asked, rec.MessageID)
		}
	}
	r.mu.RUnlock()
	if len(asked) == 0 {
		return false, nil
	}
	sender, err := h.newestAsked(ctx, conv, asked, m.seq)
	return r.isOwnerMemberID(sender), err
}

// unread is what a conversation adds to the numbers. a.mu is held. It forgets what was read
// meanwhile, and says so to those that show a notification for it.
func (a *attention) unread(ctx context.Context, conv contract.Conversation) (storage.BadgeConversation, error) {
	if c := a.convs[conv.ID]; c != nil && c.count != nil {
		return *c.count, nil
	}
	c, err := a.scan(ctx, conv)
	if err != nil {
		return storage.BadgeConversation{}, err
	}
	snap := a.rt.snapshot()
	read := a.rt.resolveOwnerReadSeq(ctx, snap, conv.ID)
	var withdraw []ws.AttentionControlItem
	if read > a.seen[conv.ID] {
		a.seen[conv.ID] = read
		withdraw = append(withdraw, withdrawRead(ws.MessageRefID(conv.ID, ""), read))
	}
	count := storage.BadgeConversation{Level: a.levels[conv.ID]}
	threads := map[string]int64{}
	left := c.messages[:0]
	for _, m := range c.messages {
		gone := m.timeline && m.seq <= read
		if !gone && m.root != "" {
			gone = m.seq <= a.rt.resolveOwnerThreadReadSeq(ctx, snap, conv.ID, m.root)
		}
		if gone {
			if m.root != "" {
				threads[m.root] = max(threads[m.root], m.seq)
			}
			continue
		}
		left = append(left, m)
		if !m.timeline {
			count.InThreads++
		}
		switch m.class {
		case messageDirect:
			count.Direct++
		case messageMention:
			count.Mentions++
		case messageReply:
			count.Replies++
		}
	}
	c.messages, c.count = left, &count
	for root, seq := range threads {
		withdraw = append(withdraw, withdrawRead(ws.MessageRefID(conv.ID, root), seq))
	}
	a.withdraw(withdraw)
	return count, nil
}

// withdrawRead is for a conversation or thread that was read up to a message.
func withdrawRead(ref string, seq int64) ws.AttentionControlItem {
	return ws.AttentionControlItem{ID: ref, Generation: int(max(1, seq)), Read: true}
}

// withdrawAll is for a conversation that is gone or muted: its threads belong to it.
func withdrawAll(conv string, seq int64) ws.AttentionControlItem {
	return ws.AttentionControlItem{ID: ws.MessageRefID(conv, ""), Generation: int(max(1, seq)), Read: true, Terminal: true}
}

func (a *attention) withdraw(items []ws.AttentionControlItem) {
	if a.opt.Withdraw == nil {
		return
	}
	for part := range slices.Chunk(items, ws.AttentionLookupMax) {
		a.opt.Withdraw(part)
	}
}

// changed is called for everything that happens in a conversation, or in all ("").
func (a *attention) changed(conv string) {
	if a == nil {
		return
	}
	a.dirtyMu.Lock()
	a.dirty[conv] = true
	a.dirtyMu.Unlock()
}

// refresh drops the counts of the conversations in which something happened. a.mu is held.
func (a *attention) refresh() {
	a.dirtyMu.Lock()
	dirty := a.dirty
	a.dirty = map[string]bool{}
	a.dirtyMu.Unlock()
	for id, c := range a.convs {
		if dirty[""] || dirty[id] {
			c.count = nil
		}
	}
}

// forget lets a conversation be looked at again: whose thread is whose has changed.
func (a *attention) forget(conv string) {
	if a == nil {
		return
	}
	a.mu.Lock()
	delete(a.convs, conv)
	a.mu.Unlock()
}

// edited is called for a message that was edited or deleted. The latter's notification goes.
func (a *attention) edited(msg contract.Message) {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	c := a.convs[msg.ConversationID]
	if c == nil {
		return
	}
	i := slices.IndexFunc(c.messages, func(m addressedMessage) bool { return m.seq == msg.Seq })
	switch {
	case msg.DeletedAt != nil && i >= 0:
		a.withdraw([]ws.AttentionControlItem{{ID: c.messages[i].ref(msg.ConversationID), Generation: int(msg.Seq), Terminal: true}})
		c.messages, c.count = slices.Delete(c.messages, i, i+1), nil
	case msg.DeletedAt != nil && a.rt.isOwnerMemberID(msg.Sender.ID), len(msg.Mentions) > 0, strings.Contains(msg.Body, "@"),
		i >= 0 && c.messages[i].class == messageMention:
		delete(a.convs, msg.ConversationID)
	}
}

// message tells the owner about a message that has just come in, if that is wanted.
func (a *attention) message(ctx context.Context, msg contract.Message) {
	if a == nil {
		return
	}
	if err := a.tell(ctx, msg); err != nil && ctx.Err() == nil {
		a.rt.logger.Warn("imv2 the owner wasn't told about a message", "message_id", msg.ID, "error", sanitizeErr(err))
	}
}

func (a *attention) tell(ctx context.Context, msg contract.Message) error {
	if msg.DeletedAt != nil || a.rt.isOwnerMemberID(msg.Sender.ID) || quietMessage(msg.ClientMsgID) || a.opt.Now().Sub(firstWritten(msg)) > notifyWithin {
		return nil
	}
	snap := a.rt.snapshot()
	if !a.rt.hostJoinedSet()[msg.ConversationID] {
		return nil
	}
	conv, err := snap.client.GetConversation(ctx, msg.ConversationID)
	if err != nil || conv.Archived {
		return err
	}
	a.mu.Lock()
	class, level, err := a.classOf(ctx, conv, msg)
	a.mu.Unlock()
	if err != nil || class == "" {
		return err
	}
	if a.opt.Preferences == nil || a.opt.Notify == nil || !a.wanted(ctx, a.opt.Preferences(ctx), conv.ID, class, level) {
		return nil
	}
	read := a.rt.resolveOwnerReadSeq(ctx, snap, conv.ID)
	if msg.RootID != "" {
		if thread := a.rt.resolveOwnerThreadReadSeq(ctx, snap, conv.ID, msg.RootID); thread > read || !msg.AlsoSend {
			read = thread
		}
	}
	if msg.Seq <= read {
		return nil
	}
	members, _ := a.rt.cachedMembers(conv.ID)
	if len(members) == 0 {
		members, _ = snap.client.ListMembers(ctx, conv.ID)
	}
	note := a.rt.describeMessage(conv, members, msg, class, snap)
	if err := note.Validate(); err != nil {
		return err
	}
	a.opt.Notify(note)
	return nil
}

// classOf finds the class of a new message, "" when the owner isn't to hear about it or did already.
func (a *attention) classOf(ctx context.Context, conv contract.Conversation, msg contract.Message) (class, level string, err error) {
	c, err := a.scan(ctx, conv)
	if err != nil {
		return "", "", err
	}
	if a.told[msg.ID] {
		return "", "", nil
	}
	a.told[msg.ID] = true
	if a.toldIDs = append(a.toldIDs, msg.ID); len(a.toldIDs) > toldMax {
		delete(a.told, a.toldIDs[0])
		a.toldIDs = a.toldIDs[1:]
	}
	level = a.levels[conv.ID]
	if i := slices.IndexFunc(c.messages, func(m addressedMessage) bool { return m.seq == msg.Seq }); i >= 0 {
		return c.messages[i].class, level, nil
	}
	if conv.Kind == contract.DM || !isMainTimelineMessage(msg) {
		return "", "", nil // in a thread that isn't the owner's
	}
	return messagePlain, level, nil
}

// wanted is the one place that says what notifies. What was chosen for the conversation goes before
// the kinds in the settings, and the main switch before everything.
func (a *attention) wanted(ctx context.Context, prefs storage.NotificationPreferences, conv, class, level string) bool {
	if !prefs.Enabled || level == levelNone {
		return false
	}
	switch level {
	case levelAll:
		return true
	case levelMentions:
		return class == messageMention || class == messageReply
	}
	if a.slackOff(ctx, prefs, conv) {
		return false
	}
	switch class {
	case messageDirect:
		return prefs.DirectMessages
	case messageMention, messageReply:
		return prefs.Mentions
	}
	return prefs.ChannelMessages
}

func levelBySettings(prefs storage.NotificationPreferences, dm, slackOff bool) string {
	switch {
	case slackOff, dm && !prefs.DirectMessages:
		return levelNone
	case dm, prefs.ChannelMessages:
		return levelAll
	case prefs.Mentions:
		return levelMentions
	}
	return levelNone
}

func (a *attention) slackOff(ctx context.Context, prefs storage.NotificationPreferences, conv string) bool {
	if prefs.SlackChannels || a.opt.Mirrored == nil {
		return false
	}
	_, mirrored := a.opt.Mirrored(ctx, conv)
	return mirrored
}

// counts says for each of these conversations what is addressed to the owner and not read.
func (a *attention) counts(ctx context.Context, convs []contract.Conversation) map[string]storage.BadgeConversation {
	if a == nil {
		return nil
	}
	prefs := storage.DefaultNotificationPreferences()
	if a.opt.Preferences != nil {
		prefs = a.opt.Preferences(ctx)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.refresh()
	out := make(map[string]storage.BadgeConversation, len(convs))
	for _, conv := range convs {
		if conv.Archived {
			continue
		}
		count, err := a.unread(ctx, conv)
		if err != nil {
			if ctx.Err() == nil {
				a.rt.logger.Warn("imv2 unread messages could not be counted", "conversation_id", conv.ID, "error", sanitizeErr(err))
			}
			continue
		}
		off := a.slackOff(ctx, prefs, conv.ID)
		count.SlackOff = count.Level == "" && off
		count.Default = levelBySettings(prefs, conv.Kind == contract.DM, off)
		out[conv.ID] = count
	}
	return out
}

// UnreadForOwner is the IM's part of the number on the Dock: the conversations the sidebar lists.
// It also takes away the notifications of those it doesn't list any more.
func (r *Runtime) UnreadForOwner(ctx context.Context) []storage.BadgeConversation {
	a := r.attention
	if a == nil {
		return nil
	}
	convs, err := r.listedConversations(ctx)
	if err != nil {
		if ctx.Err() == nil {
			r.logger.Warn("imv2 the conversations could not be counted", "error", sanitizeErr(err))
		}
		return nil
	}
	counts := a.counts(ctx, convs)
	a.mu.Lock()
	for id, c := range a.convs {
		if _, listed := counts[id]; !listed && !slices.ContainsFunc(convs, func(conv contract.Conversation) bool { return conv.ID == id }) {
			a.withdraw([]ws.AttentionControlItem{withdrawAll(id, c.through)})
			delete(a.convs, id)
			delete(a.seen, id)
		}
	}
	a.mu.Unlock()
	out := make([]storage.BadgeConversation, 0, len(counts))
	for _, count := range counts {
		out = append(out, count)
	}
	return out
}

// listedConversations are those in the sidebar, see ListDirectoryItems.
func (r *Runtime) listedConversations(ctx context.Context) ([]contract.Conversation, error) {
	convs, err := r.warmDirectoryData(ctx, true, directoryItemsMax)
	if err != nil {
		return nil, err
	}
	return listedOf(convs, directoryItemsMax), nil
}

func listedOf(convs []contract.Conversation, limit int) []contract.Conversation {
	convs = slices.DeleteFunc(slices.Clone(convs), func(c contract.Conversation) bool { return c.Archived })
	return convs[:min(len(convs), limit)]
}

// SetNotificationLevel stores which messages of a conversation notify; "" follows the settings.
func (r *Runtime) SetNotificationLevel(ctx context.Context, conv, level string) error {
	a := r.attention
	if a == nil || level != "" && !validLevel(level) {
		return &contract.Error{Code: contract.Invalid, Message: "unknown notification level"}
	}
	snap := r.snapshot()
	if _, err := snap.client.GetConversation(ctx, conv); err != nil {
		return err
	}
	a.mu.Lock()
	err := a.begin(ctx)
	if err == nil && level == "" {
		err = snap.state.del(ctx, attentionLevelPrefix+conv)
	} else if err == nil {
		err = snap.state.set(ctx, attentionLevelPrefix+conv, level)
	}
	if err == nil {
		delete(a.levels, conv)
		if level != "" {
			a.levels[conv] = level
		}
		if c := a.convs[conv]; c != nil {
			c.count = nil
			if level == levelNone {
				a.withdraw([]ws.AttentionControlItem{withdrawAll(conv, c.through)})
			}
		}
	}
	a.mu.Unlock()
	if err == nil {
		r.emitChanged("conversation", conv)
	}
	return err
}

// forgetNotificationLevel is for a conversation that was deleted.
func (r *Runtime) forgetNotificationLevel(ctx context.Context, conv string) {
	a := r.attention
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if state := r.snapshot().state; state != nil {
		_ = state.del(ctx, attentionLevelPrefix+conv)
		_ = state.del(ctx, attentionAnswers+conv)
	}
	delete(a.levels, conv)
	delete(a.answers, conv)
}

// AttentionLookup says of notifications a desktop still shows whether they are over.
func (r *Runtime) AttentionLookup(ctx context.Context, refs []ws.AttentionInboxRef) []ws.AttentionControlItem {
	snap := r.snapshot()
	joined := r.hostJoinedSet()
	out := make([]ws.AttentionControlItem, 0, len(refs))
	for _, ref := range refs {
		item := ws.AttentionControlItem{ID: ref.ID, Generation: ref.Generation}
		conv, root, ok := ws.ParseMessageRef(ref.ID)
		if !ok || snap.client == nil {
			continue
		}
		stored, err := snap.client.GetConversation(ctx, conv)
		switch {
		case err != nil && !isContractNotFound(err):
			continue
		case err != nil || stored.Archived || !joined[conv] || r.notificationLevel(ctx, conv) == levelNone:
			item.Read, item.Terminal = true, true
		case root != "":
			item.Read = r.resolveOwnerThreadReadSeq(ctx, snap, conv, root) >= int64(ref.Generation)
		default:
			item.Read = r.resolveOwnerReadSeq(ctx, snap, conv) >= int64(ref.Generation)
		}
		if h := r.historyOf(ctx, snap.client, conv); h != nil && !item.Read {
			item.Terminal = h.deleted(ctx, int64(ref.Generation))
		}
		out = append(out, item)
	}
	return out
}

// NotificationSettingsChanged lets every page read its rows again: they say what the settings amount
// to, and those of Slack leave the numbers with their switch.
func (r *Runtime) NotificationSettingsChanged() { r.emitChanged("conversations", "") }

func (r *Runtime) notificationLevel(ctx context.Context, conv string) string {
	a := r.attention
	if a == nil {
		return ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	_ = a.begin(ctx)
	return a.levels[conv]
}

// scannedMessage is a message as far as attention needs it. mentions and body are only there when it
// may mention somebody.
type scannedMessage struct {
	seq                           int64
	id, sender, clientMsgID, root string
	alsoSend, deleted             bool
	mentions                      []contract.Actor
	body                          string
}

// after lists the next messages of a conversation and its threads.
func (h *messageHistory) after(ctx context.Context, conv string, seq int64) ([]scannedMessage, error) {
	rows, err := h.read.QueryContext(ctx, `SELECT seq, id, sender, client_msg_id, COALESCE(root_id, ''), also_send, instr(data, ?) > 0,
		CASE WHEN `+mentionCandidate+` THEN data END FROM messages WHERE conv = ? AND seq > ? ORDER BY seq LIMIT ?`, deletedMark, conv, seq, h.chunk)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []scannedMessage
	for rows.Next() {
		var m scannedMessage
		var data sql.RawBytes
		if err := rows.Scan(&m.seq, &m.id, &m.sender, &m.clientMsgID, &m.root, &m.alsoSend, &m.deleted, &data); err != nil {
			return nil, err
		}
		if len(data) > 0 {
			var msg contract.Message
			if err := json.Unmarshal(data, &msg); err != nil {
				return nil, err
			}
			m.mentions, m.body = msg.Mentions, msg.Body
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// cursors says how far a member has read the conversation ("") and its threads.
func (h *messageHistory) cursors(ctx context.Context, conv, member string) (map[string]int64, error) {
	rows, err := h.read.QueryContext(ctx, `SELECT root, seq FROM cursors WHERE conv = ? AND member = ?`, conv, member)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := map[string]int64{}
	for rows.Next() {
		var root string
		var seq int64
		if err := rows.Scan(&root, &seq); err != nil {
			return nil, err
		}
		out[root] = seq
	}
	return out, rows.Err()
}

// takesPart tells whether the owner started a thread, wrote in it or was mentioned in it before.
func (h *messageHistory) takesPart(ctx context.Context, conv, root string, before int64, isOwner func(string) bool) (yes bool, err error) {
	err = eachMessage(ctx, h.read, `SELECT seq, data FROM messages WHERE id = ?2 AND conv = ?1
		UNION ALL SELECT seq, data FROM messages WHERE conv = ?1 AND root_id = ?2 AND seq < ?3`, []any{conv, root, before}, func(m contract.Message) bool {
		yes = m.DeletedAt == nil && (isOwner(m.Sender.ID) || slices.ContainsFunc(m.Mentions, func(who contract.Actor) bool { return isOwner(who.ID) }))
		return !yes
	})
	return yes, err
}

// newestAsked is the sender of the newest of these messages in the conversation itself.
func (h *messageHistory) newestAsked(ctx context.Context, conv string, ids []string, before int64) (string, error) {
	raw, err := json.Marshal(ids)
	if err != nil {
		return "", err
	}
	var sender string
	err = h.read.QueryRowContext(ctx, `SELECT sender FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND conv = ? AND root_id IS NULL AND seq < ?
		ORDER BY seq DESC LIMIT 1`, string(raw), conv, before).Scan(&sender)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return sender, err
}

func (h *messageHistory) deleted(ctx context.Context, seq int64) bool {
	var gone bool
	err := h.read.QueryRowContext(ctx, `SELECT instr(data, ?) > 0 FROM messages WHERE seq = ?`, deletedMark, seq).Scan(&gone)
	return gone || errors.Is(err, sql.ErrNoRows)
}
