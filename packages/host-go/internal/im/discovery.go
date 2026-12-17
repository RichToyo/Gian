package im

import "context"

func (s *Service) syncRemotePublicChannels(ctx context.Context, query string) ([]WirePublicChannel, error) {
	opCtx, enrID, _, _, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	channels, err := s.client.ListDiscoverableChannels(opCtx, query)
	if err != nil {
		return nil, err
	}
	for _, channel := range channels {
		conversation := wireConvToDomain(channel.Conversation)
		if err := s.store.UpsertConversationScoped(opCtx, conversation, channel.Conversation.CreatedByMemberID, ScopeCompany, enrID); err != nil {
			return nil, err
		}
	}
	return channels, nil
}
