package imv2

import (
	"context"
	"io"
	"strings"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

// splitClient implements sdk.Client with a strict split-boundary routing layer:
//   - Local-only conversations (local DMs and local channels) stay 100% in the
//     local SQLite plane and NEVER hit the remote VPS Gian-IM server.
//   - Shared multi-host conversations continue routing through the remote client.
type splitClient struct {
	rt     *Runtime
	local  sdk.Client
	remote sdk.Client
}

var _ sdk.Client = (*splitClient)(nil)

func newSplitClient(rt *Runtime, local, remote sdk.Client) *splitClient {
	return &splitClient{rt: rt, local: local, remote: remote}
}

func (s *splitClient) isLocal(ctx context.Context, convID string) (bool, error) {
	if s.local == nil || s.remote == nil {
		return s.local != nil, nil
	}
	return s.rt.resolveRoute(ctx, convID)
}

func (s *splitClient) mapActor(actor contract.Actor) contract.Actor {
	if s.rt == nil {
		return actor
	}
	return s.rt.localActorFor(actor)
}

func (s *splitClient) mapMemberID(memberID string) string {
	if s.rt == nil {
		return memberID
	}
	return s.rt.localMemberIDFor(memberID)
}

func (s *splitClient) mapMember(m contract.Member) contract.Member {
	m.Actor = s.mapActor(m.Actor)
	if m.HostID != "" {
		m.HostID = m.Actor.HostID
	}
	return m
}

func (s *splitClient) mapActors(list []contract.Actor) []contract.Actor {
	if len(list) == 0 {
		return list
	}
	out := make([]contract.Actor, len(list))
	for i, a := range list {
		out[i] = s.mapActor(a)
	}
	return out
}

func (s *splitClient) mapMemberIDs(ids []string) []string {
	if len(ids) == 0 {
		return ids
	}
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = s.mapMemberID(id)
	}
	return out
}

// --- store.Reader ---

func (s *splitClient) GetConversation(ctx context.Context, id string) (contract.Conversation, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return contract.Conversation{}, routeErr
	}
	if local {
		return s.local.GetConversation(ctx, id)
	}
	return s.remote.GetConversation(ctx, id)
}

func (s *splitClient) GetConversationByDMKey(ctx context.Context, companyID, dmKey string) (contract.Conversation, error) {
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return contract.Conversation{}, &contract.Error{Code: contract.NotFound, Message: "conversation not found"}
		}
		return s.local.GetConversationByDMKey(ctx, DefaultLocalCompanyID, dmKey)
	}
	return s.remote.GetConversationByDMKey(ctx, companyID, dmKey)
}

func (s *splitClient) ListConversations(ctx context.Context, company string) ([]contract.Conversation, error) {
	if company == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return nil, nil
		}
		return s.rt.ListLocalConversations(ctx)
	}

	epoch := s.rt.routeVersion()
	var localConvs []contract.Conversation
	var localErr error
	if s.local != nil {
		localConvs, localErr = s.local.ListConversations(ctx, DefaultLocalCompanyID)
		if localErr != nil {
			localConvs = nil
		}
	}
	remoteConvs, remoteErr := s.remote.ListConversations(ctx, company)
	if s.local != nil && localErr == nil {
		if remoteErr != nil {
			remoteConvs = nil
		}
		s.rt.recordRoutes(epoch, localConvs, remoteConvs)
	}
	if remoteErr != nil {
		// If remote is unavailable or auth-blocked, keep local-only conversations
		// accessible when any exist; otherwise preserve remote error semantics.
		if len(localConvs) > 0 && !isRemoteAuthFailure(remoteErr) {
			return localConvs, nil
		}
		return nil, remoteErr
	}

	if len(localConvs) == 0 {
		return remoteConvs, nil
	}
	seen := make(map[string]struct{}, len(remoteConvs)+len(localConvs))
	merged := make([]contract.Conversation, 0, len(remoteConvs)+len(localConvs))
	for _, c := range remoteConvs {
		seen[c.ID] = struct{}{}
		merged = append(merged, c)
	}
	for _, c := range localConvs {
		if _, dup := seen[c.ID]; dup {
			continue
		}
		seen[c.ID] = struct{}{}
		merged = append(merged, c)
	}
	return merged, nil
}

func (s *splitClient) ListDiscoverableChannels(ctx context.Context, companyID, query string) ([]contract.Conversation, error) {
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return nil, nil
		}
		return s.local.ListDiscoverableChannels(ctx, DefaultLocalCompanyID, query)
	}
	remoteChans, err := s.remote.ListDiscoverableChannels(ctx, companyID, query)
	if err != nil {
		return nil, err
	}
	if s.local == nil {
		return remoteChans, nil
	}
	localChans, lErr := s.local.ListDiscoverableChannels(ctx, DefaultLocalCompanyID, query)
	if lErr != nil || len(localChans) == 0 {
		return remoteChans, nil
	}
	seen := make(map[string]struct{}, len(remoteChans)+len(localChans))
	merged := make([]contract.Conversation, 0, len(remoteChans)+len(localChans))
	for _, c := range remoteChans {
		seen[c.ID] = struct{}{}
		merged = append(merged, c)
	}
	for _, c := range localChans {
		if _, dup := seen[c.ID]; dup {
			continue
		}
		seen[c.ID] = struct{}{}
		merged = append(merged, c)
	}
	return merged, nil
}

func (s *splitClient) GetMember(ctx context.Context, id, member string) (contract.Member, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return contract.Member{}, routeErr
	}
	if local {
		return s.local.GetMember(ctx, id, s.mapMemberID(member))
	}
	return s.remote.GetMember(ctx, id, member)
}

func (s *splitClient) ListMembers(ctx context.Context, id string) ([]contract.Member, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return nil, routeErr
	}
	if local {
		return s.local.ListMembers(ctx, id)
	}
	return s.remote.ListMembers(ctx, id)
}

func (s *splitClient) GetMessage(ctx context.Context, id, message string) (contract.Message, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return contract.Message{}, routeErr
	}
	if local {
		return s.local.GetMessage(ctx, id, message)
	}
	return s.remote.GetMessage(ctx, id, message)
}

func (s *splitClient) ListMessages(ctx context.Context, id, root string) ([]contract.Message, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return nil, routeErr
	}
	if local {
		return s.local.ListMessages(ctx, id, root)
	}
	return s.remote.ListMessages(ctx, id, root)
}

func (s *splitClient) SearchMessages(ctx context.Context, companyID, convID string, visibleActorIDs []string, query string, limit int) ([]contract.Message, error) {
	if convID != "" {
		local, routeErr := s.isLocal(ctx, convID)
		if routeErr != nil {
			return nil, routeErr
		}
		if local {
			return s.local.SearchMessages(ctx, DefaultLocalCompanyID, convID, s.mapMemberIDs(visibleActorIDs), query, limit)
		}
		return s.remote.SearchMessages(ctx, companyID, convID, visibleActorIDs, query, limit)
	}
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return nil, nil
		}
		return s.local.SearchMessages(ctx, DefaultLocalCompanyID, "", s.mapMemberIDs(visibleActorIDs), query, limit)
	}
	remoteMsgs, err := s.remote.SearchMessages(ctx, companyID, "", visibleActorIDs, query, limit)
	if err != nil {
		return nil, err
	}
	if s.local == nil {
		return remoteMsgs, nil
	}
	localMsgs, lErr := s.local.SearchMessages(ctx, DefaultLocalCompanyID, "", s.mapMemberIDs(visibleActorIDs), query, limit)
	if lErr != nil || len(localMsgs) == 0 {
		return remoteMsgs, nil
	}
	seen := make(map[string]struct{}, len(remoteMsgs)+len(localMsgs))
	out := make([]contract.Message, 0, len(remoteMsgs)+len(localMsgs))
	for _, m := range remoteMsgs {
		seen[m.ID] = struct{}{}
		out = append(out, m)
	}
	for _, m := range localMsgs {
		if _, dup := seen[m.ID]; dup {
			continue
		}
		seen[m.ID] = struct{}{}
		out = append(out, m)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (s *splitClient) ListPins(ctx context.Context, id string) ([]contract.Pin, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return nil, routeErr
	}
	if local {
		return s.local.ListPins(ctx, id)
	}
	return s.remote.ListPins(ctx, id)
}

func (s *splitClient) ListSaved(ctx context.Context, id, member string) ([]contract.SavedItem, error) {
	if id != "" {
		local, routeErr := s.isLocal(ctx, id)
		if routeErr != nil {
			return nil, routeErr
		}
		if local {
			return s.local.ListSaved(ctx, id, s.mapMemberID(member))
		}
		return s.remote.ListSaved(ctx, id, member)
	}
	if s.remote == nil {
		return s.local.ListSaved(ctx, "", s.mapMemberID(member))
	}
	remoteItems, err := s.remote.ListSaved(ctx, "", member)
	if err != nil {
		return nil, err
	}
	if s.local == nil {
		return remoteItems, nil
	}
	localItems, lErr := s.local.ListSaved(ctx, "", s.mapMemberID(member))
	if lErr != nil || len(localItems) == 0 {
		return remoteItems, nil
	}
	return append(remoteItems, localItems...), nil
}

func (s *splitClient) ListDrafts(ctx context.Context, id, member string) ([]contract.Draft, error) {
	if id != "" {
		local, routeErr := s.isLocal(ctx, id)
		if routeErr != nil {
			return nil, routeErr
		}
		if local {
			return s.local.ListDrafts(ctx, id, s.mapMemberID(member))
		}
		return s.remote.ListDrafts(ctx, id, member)
	}
	if s.remote == nil {
		return s.local.ListDrafts(ctx, "", s.mapMemberID(member))
	}
	remoteItems, err := s.remote.ListDrafts(ctx, "", member)
	if err != nil {
		return nil, err
	}
	if s.local == nil {
		return remoteItems, nil
	}
	localItems, lErr := s.local.ListDrafts(ctx, "", s.mapMemberID(member))
	if lErr != nil || len(localItems) == 0 {
		return remoteItems, nil
	}
	return append(remoteItems, localItems...), nil
}

func (s *splitClient) ListThreadFollows(ctx context.Context, id, member string) ([]contract.ThreadFollow, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return nil, routeErr
	}
	if local {
		return s.local.ListThreadFollows(ctx, id, s.mapMemberID(member))
	}
	return s.remote.ListThreadFollows(ctx, id, member)
}

func (s *splitClient) GetReadCursor(ctx context.Context, id, member string) (contract.ReadCursor, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return contract.ReadCursor{}, routeErr
	}
	if local {
		return s.local.GetReadCursor(ctx, id, s.mapMemberID(member))
	}
	return s.remote.GetReadCursor(ctx, id, member)
}

func (s *splitClient) GetThreadReadCursor(ctx context.Context, id, member, root string) (contract.ThreadReadCursor, error) {
	local, routeErr := s.isLocal(ctx, id)
	if routeErr != nil {
		return contract.ThreadReadCursor{}, routeErr
	}
	if local {
		return s.local.GetThreadReadCursor(ctx, id, s.mapMemberID(member), root)
	}
	return s.remote.GetThreadReadCursor(ctx, id, member, root)
}

func (s *splitClient) GetAsk(ctx context.Context, convID, askID string) (contract.Ask, error) {
	local, routeErr := s.isLocal(ctx, convID)
	if routeErr != nil {
		return contract.Ask{}, routeErr
	}
	if local {
		return s.local.GetAsk(ctx, convID, askID)
	}
	return s.remote.GetAsk(ctx, convID, askID)
}

func (s *splitClient) ListPendingAsks(ctx context.Context, companyID, convID string, visibleActorIDs []string) ([]contract.Ask, error) {
	if convID != "" {
		local, routeErr := s.isLocal(ctx, convID)
		if routeErr != nil {
			return nil, routeErr
		}
		if local {
			return s.local.ListPendingAsks(ctx, DefaultLocalCompanyID, convID, s.mapMemberIDs(visibleActorIDs))
		}
		return s.remote.ListPendingAsks(ctx, companyID, convID, visibleActorIDs)
	}
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return nil, nil
		}
		return s.local.ListPendingAsks(ctx, DefaultLocalCompanyID, "", s.mapMemberIDs(visibleActorIDs))
	}
	remoteAsks, err := s.remote.ListPendingAsks(ctx, companyID, "", visibleActorIDs)
	if err != nil {
		return nil, err
	}
	if s.local == nil {
		return remoteAsks, nil
	}
	localAsks, lErr := s.local.ListPendingAsks(ctx, DefaultLocalCompanyID, "", s.mapMemberIDs(visibleActorIDs))
	if lErr != nil || len(localAsks) == 0 {
		return remoteAsks, nil
	}
	return append(remoteAsks, localAsks...), nil
}

// --- store.EventLog ---

func (s *splitClient) ListEvents(ctx context.Context, companyID string, afterSeq int64, limit int) ([]contract.Event, error) {
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return nil, nil
		}
		return s.local.ListEvents(ctx, DefaultLocalCompanyID, afterSeq, limit)
	}
	return s.remote.ListEvents(ctx, companyID, afterSeq, limit)
}

func (s *splitClient) LatestSeq(ctx context.Context, companyID string) (int64, error) {
	if companyID == DefaultLocalCompanyID || s.remote == nil {
		if s.local == nil {
			return 0, nil
		}
		return s.local.LatestSeq(ctx, DefaultLocalCompanyID)
	}
	return s.remote.LatestSeq(ctx, companyID)
}

// --- core.API mutations ---

func (s *splitClient) CreateConversation(ctx context.Context, cmd contract.CreateConversationCmd) (contract.Conversation, error) {
	if cmd.CompanyID == DefaultLocalCompanyID || s.remote == nil {
		cmd.CompanyID = DefaultLocalCompanyID
		cmd.Actor = s.mapActor(cmd.Actor)
		conv, err := s.local.CreateConversation(ctx, cmd)
		if err == nil {
			s.rt.markLocalConversation(conv.ID)
		}
		return conv, err
	}
	return s.remote.CreateConversation(ctx, cmd)
}

func (s *splitClient) GetOrCreateDM(ctx context.Context, cmd contract.GetOrCreateDMCmd) (contract.Conversation, error) {
	if cmd.CompanyID == DefaultLocalCompanyID || s.remote == nil {
		cmd.CompanyID = DefaultLocalCompanyID
		cmd.Actor = s.mapActor(cmd.Actor)
		cmd.PeerMemberID = s.mapMemberID(cmd.PeerMemberID)
		if strings.TrimSpace(cmd.PeerHostID) == "" {
			cmd.PeerHostID = s.rt.standaloneHostID
		}
		conv, err := s.local.GetOrCreateDM(ctx, cmd)
		if err == nil {
			s.rt.markLocalConversation(conv.ID)
		}
		return conv, err
	}
	return s.remote.GetOrCreateDM(ctx, cmd)
}

func (s *splitClient) JoinConversation(ctx context.Context, cmd contract.JoinConversationCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.JoinConversation(ctx, cmd)
	}
	return s.remote.JoinConversation(ctx, cmd)
}

func (s *splitClient) UpdateConversation(ctx context.Context, cmd contract.UpdateConversationCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.UpdateConversation(ctx, cmd)
	}
	return s.remote.UpdateConversation(ctx, cmd)
}

func (s *splitClient) DeleteConversation(ctx context.Context, cmd contract.DeleteConversationCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		err := s.local.DeleteConversation(ctx, cmd)
		if err == nil {
			s.rt.unmarkLocalConversation(cmd.ConversationID)
		}
		return err
	}
	return s.remote.DeleteConversation(ctx, cmd)
}

func (s *splitClient) UpsertMember(ctx context.Context, cmd contract.UpsertMemberCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		cmd.Member = s.mapMember(cmd.Member)
		return s.local.UpsertMember(ctx, cmd)
	}
	return s.remote.UpsertMember(ctx, cmd)
}

func (s *splitClient) RemoveMember(ctx context.Context, cmd contract.RemoveMemberCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		cmd.MemberID = s.mapMemberID(cmd.MemberID)
		return s.local.RemoveMember(ctx, cmd)
	}
	return s.remote.RemoveMember(ctx, cmd)
}

func (s *splitClient) SendMessage(ctx context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return contract.Message{}, routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		cmd.Mentions = s.mapActors(cmd.Mentions)
		return s.local.SendMessage(ctx, cmd)
	}
	return s.remote.SendMessage(ctx, cmd)
}

func (s *splitClient) EditMessage(ctx context.Context, cmd contract.EditMessageCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.EditMessage(ctx, cmd)
	}
	return s.remote.EditMessage(ctx, cmd)
}

func (s *splitClient) DeleteMessage(ctx context.Context, cmd contract.DeleteMessageCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.DeleteMessage(ctx, cmd)
	}
	return s.remote.DeleteMessage(ctx, cmd)
}

func (s *splitClient) ToggleReaction(ctx context.Context, cmd contract.ToggleReactionCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.ToggleReaction(ctx, cmd)
	}
	return s.remote.ToggleReaction(ctx, cmd)
}

func (s *splitClient) SetPin(ctx context.Context, cmd contract.SetPinCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.SetPin(ctx, cmd)
	}
	return s.remote.SetPin(ctx, cmd)
}

func (s *splitClient) MarkRead(ctx context.Context, cmd contract.MarkReadCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.MarkRead(ctx, cmd)
	}
	return s.remote.MarkRead(ctx, cmd)
}

func (s *splitClient) MarkThreadRead(ctx context.Context, cmd contract.MarkThreadReadCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.MarkThreadRead(ctx, cmd)
	}
	return s.remote.MarkThreadRead(ctx, cmd)
}

func (s *splitClient) MarkAllThreadsRead(ctx context.Context, cmd contract.MarkAllThreadsReadCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.MarkAllThreadsRead(ctx, cmd)
	}
	return s.remote.MarkAllThreadsRead(ctx, cmd)
}

func (s *splitClient) SetThreadFollow(ctx context.Context, cmd contract.SetThreadFollowCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.SetThreadFollow(ctx, cmd)
	}
	return s.remote.SetThreadFollow(ctx, cmd)
}

func (s *splitClient) SetSaved(ctx context.Context, cmd contract.SetSavedCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.SetSaved(ctx, cmd)
	}
	return s.remote.SetSaved(ctx, cmd)
}

func (s *splitClient) SetSavedDone(ctx context.Context, cmd contract.SetSavedDoneCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.SetSavedDone(ctx, cmd)
	}
	return s.remote.SetSavedDone(ctx, cmd)
}

func (s *splitClient) SaveDraft(ctx context.Context, cmd contract.SaveDraftCmd) error {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.SaveDraft(ctx, cmd)
	}
	return s.remote.SaveDraft(ctx, cmd)
}

func (s *splitClient) PublishAsk(ctx context.Context, cmd contract.PublishAskCmd) (contract.Ask, error) {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return contract.Ask{}, routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.PublishAsk(ctx, cmd)
	}
	return s.remote.PublishAsk(ctx, cmd)
}

func (s *splitClient) AnswerAsk(ctx context.Context, cmd contract.AnswerAskCmd) (contract.Ask, error) {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return contract.Ask{}, routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.AnswerAsk(ctx, cmd)
	}
	return s.remote.AnswerAsk(ctx, cmd)
}

func (s *splitClient) AckAsk(ctx context.Context, cmd contract.AckAskCmd) (contract.Ask, error) {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return contract.Ask{}, routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.AckAsk(ctx, cmd)
	}
	return s.remote.AckAsk(ctx, cmd)
}

func (s *splitClient) CancelAsk(ctx context.Context, cmd contract.CancelAskCmd) (contract.Ask, error) {
	local, routeErr := s.isLocal(ctx, cmd.ConversationID)
	if routeErr != nil {
		return contract.Ask{}, routeErr
	}
	if local {
		cmd.Actor = s.mapActor(cmd.Actor)
		return s.local.CancelAsk(ctx, cmd)
	}
	return s.remote.CancelAsk(ctx, cmd)
}

// --- sdk.Client extras ---

func (s *splitClient) Subscribe(ctx context.Context) (<-chan contract.Event, error) {
	if s.remote == nil {
		return s.local.Subscribe(ctx)
	}
	return s.remote.Subscribe(ctx)
}

func (s *splitClient) CanSendOffline(ctx context.Context, convID string) (bool, error) {
	local, routeErr := s.isLocal(ctx, convID)
	if routeErr != nil {
		return false, routeErr
	}
	if local {
		return true, nil
	}
	return s.remote.CanSendOffline(ctx, convID)
}

func (s *splitClient) UploadAttachment(ctx context.Context, convID, filename string, content io.Reader) (contract.AttachmentRef, error) {
	local, routeErr := s.isLocal(ctx, convID)
	if routeErr != nil {
		return contract.AttachmentRef{}, routeErr
	}
	if local {
		return s.local.UploadAttachment(ctx, convID, filename, content)
	}
	return s.remote.UploadAttachment(ctx, convID, filename, content)
}

func (s *splitClient) DownloadAttachment(ctx context.Context, convID, attachmentID string) (contract.AttachmentRef, io.ReadCloser, error) {
	local, routeErr := s.isLocal(ctx, convID)
	if routeErr != nil {
		return contract.AttachmentRef{}, nil, routeErr
	}
	if local {
		return s.local.DownloadAttachment(ctx, convID, attachmentID)
	}
	return s.remote.DownloadAttachment(ctx, convID, attachmentID)
}
