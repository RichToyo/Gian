package imv2

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type historyPage struct {
	Items      []historyItem  `json:"items"`
	NextCursor *string        `json:"next_cursor"`
	HasMore    bool           `json:"has_more"`
	Counts     map[string]int `json:"counts"`
}

type historyItem struct {
	// Preserve the original conversation search fields for existing panels.
	im.MessageSearchResult
	ConversationID string              `json:"conversation_id"`
	MessageID      string              `json:"message_id"`
	RootID         *string             `json:"root_id"`
	ThreadReply    bool                `json:"thread_reply"`
	SenderMemberID string              `json:"sender_member_id"`
	CreatedAt      string              `json:"created_at"`
	Attachments    []historyAttachment `json:"attachments"`
	Links          []string            `json:"links"`
}

type historyAttachment struct {
	ID      string         `json:"id"`
	Kind    string         `json:"kind"`
	Name    string         `json:"name"`
	Type    string         `json:"type"`
	Size    int64          `json:"size"`
	RawURL  string         `json:"raw_url"`
	Sender  historySender  `json:"sender"`
	Message historyMessage `json:"message"`
}

type historySender struct {
	MemberID string `json:"sender_member_id"`
	Name     string `json:"name"`
}

type historyMessage struct {
	MessageID string  `json:"message_id"`
	RootID    *string `json:"root_id"`
	CreatedAt string  `json:"created_at"`
	Snippet   string  `json:"snippet"`
}

func isHistoryTab(kind string) bool {
	switch kind {
	case "all", "messages", "files", "links", "images":
		return true
	}
	return false
}

func parseHistorySearch(req *http.Request) (historySearch, error) {
	var s historySearch
	p, err := url.ParseQuery(req.URL.RawQuery)
	if err != nil {
		return s, errors.New("invalid search parameters")
	}
	id := strings.TrimSpace(p.Get("conversation_id"))
	if pathID := req.PathValue("id"); pathID != "" {
		if id != "" && id != pathID {
			return s, errors.New("conflicting conversation IDs")
		}
		id = pathID
	}
	if id == "" || len(p["conversation_id"]) > 1 || (p.Get("scope") != "" && p.Get("scope") != messageSearchScopeConversation) {
		return s, errors.New("one conversation is required")
	}
	kind := p.Get("kind")
	if !p.Has("kind") {
		kind = "all"
	}
	if !isHistoryTab(kind) || len(p["kind"]) > 1 {
		return s, errors.New("kind must be all, messages, files, links or images")
	}
	q := strings.TrimSpace(p.Get("q"))
	if utf8.RuneCountInString(q) > messageSearchMaxQueryRunes {
		return s, errors.New("query must be at most 256 characters")
	}
	s.limit = 50
	if p.Has("limit") {
		s.limit, err = strconv.Atoi(p.Get("limit"))
		if err != nil || s.limit < 1 || s.limit > 200 {
			return s, errors.New("limit must be between 1 and 200")
		}
	}
	s.messageSearchFilter = messageSearchFilter{
		conversationID: id, kind: messageSearchKind(kind), only: true,
		senderID: strings.TrimSpace(p.Get("sender_id")),
	}
	s.terms = parseMessageSearchTerms(q)
	s.after, err = decodeMessageSearchCursor(p.Get("cursor"), s.terms, s.messageSearchFilter)
	return s, err
}

func (r *Runtime) handleHistorySearch(w http.ResponseWriter, req *http.Request) {
	// Older panels fall back here when the index cannot cover the query.
	p := req.URL.Query()
	legacy := req.PathValue("id") != "" && !p.Has("kind") && !p.Has("cursor") && !p.Has("sender_id") && !p.Has("conversation_id")
	if legacy && utf8.RuneCountInString(strings.TrimSpace(p.Get("q"))) > messageSearchMaxQueryRunes {
		r.handleSearchMessages(w, req)
		return
	}
	s, err := parseHistorySearch(req)
	if err != nil {
		writeSDKError(w, &contract.Error{Code: contract.Invalid, Message: err.Error()})
		return
	}
	if !r.isHostJoined(s.conversationID) {
		writeSDKError(w, &contract.Error{Code: contract.NotFound, Message: errMessageSearchNotCovered.Error()})
		return
	}
	ctx := req.Context()
	h := r.historyOf(ctx, r.Client(), s.conversationID)
	if h == nil {
		if legacy {
			r.handleSearchMessages(w, req)
			return
		}
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"code": string(im.HostErrUnsupported), "message": "history tabs require a local conversation"})
		return
	}
	r.mu.RLock()
	indexed := r.messageSearch != nil
	r.mu.RUnlock()
	page, messages, err := s.search(ctx, h, r.LocalOwner().ID, indexed)
	if errors.Is(err, errMessageSearchNotCovered) {
		if legacy {
			r.handleSearchMessages(w, req)
			return
		}
		err = &contract.Error{Code: contract.NotFound, Message: err.Error()}
	}
	if err != nil {
		writeSDKError(w, err)
		return
	}
	page.Items = make([]historyItem, 0, len(messages))
	for _, m := range messages {
		item := historyItem{
			ConversationID: m.ConversationID, MessageID: m.ID, ThreadReply: m.RootID != "",
			SenderMemberID: m.Sender.ID,
			CreatedAt:      im.FormatTimestamp(m.CreatedAt), Links: historyLinks(m.Body),
			Attachments: []historyAttachment{},
		}
		if item.ThreadReply {
			item.RootID = &m.RootID
		}
		snippet, _ := messageSnippet(m.Body, s.terms)
		item.MessageSearchResult = im.MessageSearchResult{
			EntryID: m.ID, SenderID: m.Sender.ID, Sender: r.displayNameForMember(m.Sender.ID),
			Timestamp: item.CreatedAt, Snippet: snippet, RootID: item.RootID,
		}
		bodyMatch := containsAllSearchTerms(messageSearchBody(m), s.terms)
		for _, a := range m.Attachments {
			tab := historyAttachmentTab(a)
			if tab == "" {
				continue
			}
			if s.kind == "files" || s.kind == "images" {
				if tab != string(s.kind) || !bodyMatch && !s.matchesFilename(a) {
					continue
				}
			}
			item.Attachments = append(item.Attachments, historyAttachment{
				ID: a.ID, Kind: attachmentKindFromRef(a), Name: a.Name,
				Type: a.ContentType, Size: a.Size,
				RawURL:  "/api/pa/channels/" + url.PathEscape(m.ConversationID) + "/attachments/" + url.PathEscape(a.ID),
				Sender:  historySender{MemberID: m.Sender.ID, Name: item.Sender},
				Message: historyMessage{MessageID: m.ID, RootID: item.RootID, CreatedAt: item.CreatedAt, Snippet: snippet},
			})
		}
		page.Items = append(page.Items, item)
	}
	writeJSON(w, http.StatusOK, page)
}
