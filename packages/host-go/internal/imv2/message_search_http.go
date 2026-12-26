package imv2

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

const messageSearchScopeConversation = "conversation"

// MessageSearchItem is one message found by GET /api/im/search. The names
// follow im.MessageSearchResult, the item of the one-conversation search.
type MessageSearchItem struct {
	ConversationID    string `json:"conversationId"`
	ConversationKind  string `json:"conversationKind"` // "channel" | "dm"
	ConversationTitle string `json:"conversationTitle"`
	EntryID           string `json:"entryId"`
	// RootID is the thread the message is a reply in; null in the timeline.
	RootID    *string `json:"rootId"`
	SenderID  string  `json:"senderId"`
	Sender    string  `json:"sender"`
	Timestamp string  `json:"timestamp"`
	// Snippet is plain text on one line, never HTML.
	Snippet string               `json:"snippet"`
	Ranges  []MessageSearchRange `json:"ranges"`
}

type messageSearchTotal struct {
	Count int `json:"count"`
	// Complete is false when there are more matches than were counted.
	Complete bool `json:"complete"`
}

type messageSearchSender struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type messageSearchConversation struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title"`
	Count int    `json:"count"`
}

// messageSearchResponse is the answer of GET /api/im/search. Total, Senders
// and Conversations come with the first page only.
type messageSearchResponse struct {
	Items         []MessageSearchItem         `json:"items"`
	NextCursor    *string                     `json:"nextCursor"`
	Scope         string                      `json:"scope,omitempty"` // as asked for: a Host that does not know it leaves it out
	Coverage      messageSearchCoverage       `json:"coverage"`
	Total         *messageSearchTotal         `json:"total,omitempty"`
	Senders       []messageSearchSender       `json:"senders,omitempty"`
	Conversations []messageSearchConversation `json:"conversations,omitempty"`
}

// handleSearchAllMessages answers GET /api/im/search: every message the owner
// can read in this Host's conversations, newest first.
//
//	q                what to look for; all words must be in the message, words in
//	                 double quotes together. At most 256 characters. Without q the
//	                 answer has no items and says how far the index is.
//	conversation_id  only this conversation
//	scope            "conversation": search conversation_id as if there were no
//	                 other one: senders and coverage are about it alone. 404 when
//	                 this search does not cover it (archived, not on this Host,
//	                 or the owner is no member).
//	sender_id        only messages by this member
//	kind             channel | dm | thread (replies in threads)
//	limit            1 to 50, 20 when absent
//	cursor           nextCursor of the page before, with the same search
func (r *Runtime) handleSearchAllMessages(w http.ResponseWriter, req *http.Request) {
	if isHistoryTab(req.URL.Query().Get("kind")) {
		r.handleHistorySearch(w, req)
		return
	}
	invalid := func(message string) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": message})
	}
	r.mu.RLock()
	index, mode := r.messageSearch, r.mode
	r.mu.RUnlock()
	if index == nil || mode != ModeLocal {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"code": string(im.HostErrUnsupported), "message": "message search is not available on this Host"})
		return
	}

	params := req.URL.Query()
	query := strings.TrimSpace(params.Get("q"))
	if utf8.RuneCountInString(query) > messageSearchMaxQueryRunes {
		invalid("query must be at most 256 characters")
		return
	}
	limit := messageSearchDefaultLimit
	if raw := params.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > messageSearchMaxLimit {
			invalid("limit must be between 1 and 50")
			return
		}
		limit = n
	}
	filter := messageSearchFilter{
		conversationID: strings.TrimSpace(params.Get("conversation_id")),
		senderID:       strings.TrimSpace(params.Get("sender_id")),
		kind:           messageSearchKind(params.Get("kind")),
		only:           params.Get("scope") == messageSearchScopeConversation,
	}
	if scope := params.Get("scope"); scope != "" && (!filter.only || filter.conversationID == "") {
		invalid("scope must be conversation, with a conversation_id")
		return
	}
	switch filter.kind {
	case messageSearchAnyKind, messageSearchChannels, messageSearchDMs, messageSearchThreads:
	default:
		invalid("kind must be channel, dm or thread")
		return
	}
	terms := parseMessageSearchTerms(query)
	after, err := decodeMessageSearchCursor(params.Get("cursor"), terms, filter)
	if err != nil {
		invalid(err.Error())
		return
	}

	joined := r.hostJoinedSet()
	page, err := index.search(req.Context(), r.LocalOwner().ID, func(id string) bool { return joined[id] }, terms, filter, after, limit)
	if errors.Is(err, errMessageSearchNotCovered) {
		writeJSON(w, http.StatusNotFound, map[string]string{"code": string(im.HostErrNotFound), "message": err.Error()})
		return
	}
	if err != nil {
		if req.Context().Err() == nil {
			index.searchFailed(err)
			writeSDKError(w, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, r.messageSearchResponse(page, terms, filter))
}

func (r *Runtime) messageSearchResponse(page messageSearchPage, terms []string, filter messageSearchFilter) messageSearchResponse {
	names := make(map[string]string)
	name := func(memberID string) string {
		if _, ok := names[memberID]; !ok {
			names[memberID] = r.displayNameForMember(memberID)
		}
		return names[memberID]
	}
	title := func(id string) string {
		conv := page.conversationsByID[id]
		if conv.Kind == contract.DM && page.dmPeers[id] != "" {
			return name(page.dmPeers[id])
		}
		return firstNonEmpty(conv.Name, id)
	}

	out := messageSearchResponse{Items: make([]MessageSearchItem, 0, len(page.messages)), Coverage: page.coverage}
	if filter.only {
		out.Scope = messageSearchScopeConversation
	}
	for _, msg := range page.messages {
		item := MessageSearchItem{
			ConversationID:    msg.ConversationID,
			ConversationKind:  string(page.conversationsByID[msg.ConversationID].Kind),
			ConversationTitle: title(msg.ConversationID),
			EntryID:           msg.ID,
			SenderID:          msg.Sender.ID,
			Sender:            name(msg.Sender.ID),
			Timestamp:         im.FormatTimestamp(msg.CreatedAt),
		}
		if msg.RootID != "" {
			item.RootID = &msg.RootID
		}
		item.Snippet, item.Ranges = messageSnippet(msg.Body, terms)
		out.Items = append(out.Items, item)
	}
	if page.next != nil {
		cursor := encodeMessageSearchCursor(*page.next, terms, filter)
		out.NextCursor = &cursor
	}
	if page.counted {
		out.Total = &messageSearchTotal{Count: page.total, Complete: page.totalComplete}
		for _, sender := range page.senders {
			out.Senders = append(out.Senders, messageSearchSender{ID: sender.id, Name: name(sender.id), Count: sender.count})
		}
		for _, conv := range page.conversations {
			out.Conversations = append(out.Conversations, messageSearchConversation{
				ID: conv.id, Kind: string(page.conversationsByID[conv.id].Kind), Title: title(conv.id), Count: conv.count,
			})
		}
	}
	return out
}
