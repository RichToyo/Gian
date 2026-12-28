package imv2

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"hash/crc32"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// The pinned SDK has no revision field. Serialize the SDK read/check/write
// for all windows on this Host and keep only a counter and content digest in
// the account-scoped state store. Changes made outside this Host are observed
// on the next SDK read; the SDK cannot offer cross-Host compare-and-swap.
type draftStamp struct {
	Revision int64
	Digest   string
}

func (s runtimeSnapshot) draftStamp(ctx context.Context, conv, root, body string, write bool) (int64, error) {
	if s.state == nil {
		return 0, fmt.Errorf("draft revision store unavailable")
	}
	identity, _ := json.Marshal([]string{s.serverURL, s.companyID, s.owner.ID, conv, root})
	key := fmt.Sprintf("draft:%x", sha256.Sum256(identity))
	raw, found, err := s.state.get(ctx, key)
	if err != nil {
		return 0, err
	}
	var stamp draftStamp
	if found {
		if err := json.Unmarshal([]byte(raw), &stamp); err != nil {
			return 0, err
		}
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(body)))
	if write || stamp.Digest != digest {
		stamp.Revision++
		stamp.Digest = digest
		data, _ := json.Marshal(stamp)
		if err := s.state.set(ctx, key, string(data)); err != nil {
			return 0, err
		}
	}
	return stamp.Revision, nil
}

func (r *Runtime) lockDrafts(conv string) func() {
	lock := &r.draftLocks[crc32.ChecksumIEEE([]byte(conv))%uint32(len(r.draftLocks))]
	lock.Lock()
	return lock.Unlock
}

func (s runtimeSnapshot) readDrafts(ctx context.Context, conv string) ([]im.Draft, error) {
	drafts, err := s.client.ListDrafts(ctx, conv, s.owner.ID)
	if err != nil {
		return nil, err
	}
	out := make([]im.Draft, 0, len(drafts))
	for _, d := range drafts {
		revision, err := s.draftStamp(ctx, conv, d.RootID, d.Body, false)
		if err != nil {
			return nil, err
		}
		row := im.Draft{ConversationID: d.ConversationID, Body: d.Body, UpdatedAt: im.FormatTimestamp(d.UpdatedAt), Revision: revision}
		if d.RootID != "" {
			row.RootID = &d.RootID
		}
		out = append(out, row)
	}
	return out, nil
}

func (r *Runtime) saveDraft(ctx context.Context, s runtimeSnapshot, cmd contract.SaveDraftCmd, condition im.DraftCondition) (int64, error) {
	if !condition.Valid() || cmd.ConversationID == "" {
		return 0, &contract.Error{Code: contract.Invalid, Message: "invalid draft request"}
	}
	if s.state == nil {
		return 0, fmt.Errorf("draft revision store unavailable")
	}
	unlock := r.lockDrafts(cmd.ConversationID)
	defer unlock()
	ctx, cancel := r.withWANTimeout(ctx, wanRequestTimeout)
	defer cancel()
	drafts, err := s.readDrafts(ctx, cmd.ConversationID)
	if err != nil {
		return 0, err
	}
	var current *im.Draft
	for _, d := range drafts {
		if d.RootID == nil && cmd.RootID == "" || d.RootID != nil && *d.RootID == cmd.RootID {
			current = &d
			break
		}
	}
	if err := im.CheckDraft(condition, current); err != nil {
		return 0, err
	}
	if err := s.client.SaveDraft(ctx, cmd); err != nil {
		return 0, err
	}
	return s.draftStamp(context.WithoutCancel(ctx), cmd.ConversationID, cmd.RootID, cmd.Body, true)
}
