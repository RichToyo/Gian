package imv2

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type threadCursorKey struct {
	convID string
	rootID string
}

// isMainTimelineMessage reports whether m belongs to the main channel/DM
// timeline (top-level posts or thread replies explicitly mirrored via also_send).
// Thread-only replies (RootID != "" && !AlsoSend) are tracked per-thread via
// ThreadReadCursor and must never be counted against the main timeline cursor.
func isMainTimelineMessage(m contract.Message) bool {
	return m.RootID == "" || m.AlsoSend
}

func isContractNotFound(err error) bool {
	var ce *contract.Error
	return errors.As(err, &ce) && ce.Code == contract.NotFound
}

const (
	wanRequestTimeout          = 6 * time.Second
	remoteMembersBotTimeout    = 6 * time.Second
	remoteMembersHumanTimeout  = 20 * time.Second
	remoteMembersHumanGrace    = 300 * time.Millisecond
	directoryFanoutConcurrency = 8
	directoryWarmConnectedTTL  = 15 * time.Second
	directoryWarmFallbackTTL   = 3 * time.Second
	remoteDirFailureBackoff    = 10 * time.Second
	remoteHumansFailureBackoff = 60 * time.Second
	maxCachedMetaDataURLLen    = 4096
)

type sfCall struct {
	done chan struct{}
	val  any
	err  error
}

// singleflightGroup coalesces concurrent calls sharing the same key without
// holding any lock across network I/O. Individual callers honor their own
// context cancellation while the shared work runs with a detached context.
type singleflightGroup struct {
	mu    sync.Mutex
	calls map[string]*sfCall
}

func (g *singleflightGroup) Do(ctx context.Context, key string, baseCtx context.Context, fn func(context.Context) (any, error)) (any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*sfCall)
	}
	if existing, ok := g.calls[key]; ok {
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-existing.done:
			return existing.val, existing.err
		}
	}
	c := &sfCall{done: make(chan struct{})}
	g.calls[key] = c
	g.mu.Unlock()

	go func() {
		defer func() {
			g.mu.Lock()
			if g.calls[key] == c {
				delete(g.calls, key)
			}
			g.mu.Unlock()
			close(c.done)
		}()
		c.val, c.err = fn(baseCtx)
	}()

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.done:
		return c.val, c.err
	}
}

// runBounded executes fn(ctx, i) for i in [0, total) using at most maxWorkers
// concurrent goroutines. No mutex is held across fn.
func runBounded(ctx context.Context, total int, maxWorkers int, fn func(context.Context, int)) {
	if total <= 0 {
		return
	}
	if maxWorkers <= 0 {
		maxWorkers = directoryFanoutConcurrency
	}
	if maxWorkers > total {
		maxWorkers = total
	}
	if maxWorkers == 1 {
		for i := 0; i < total; i++ {
			if ctx.Err() != nil {
				return
			}
			fn(ctx, i)
		}
		return
	}
	jobs := make(chan int, total)
	for i := 0; i < total; i++ {
		jobs <- i
	}
	close(jobs)

	var wg sync.WaitGroup
	wg.Add(maxWorkers)
	for w := 0; w < maxWorkers; w++ {
		go func() {
			defer wg.Done()
			for idx := range jobs {
				if ctx.Err() != nil {
					return
				}
				fn(ctx, idx)
			}
		}()
	}
	wg.Wait()
}

// stripOversizedMetadataBlobs removes giant inline base64 data URLs (such as
// multi-MB profile avatars) from cached member metadata so memory and SQLite
// state remain fast and compact.
func stripOversizedMetadataBlobs(raw json.RawMessage) json.RawMessage {
	if len(raw) <= maxCachedMetaDataURLLen {
		return raw
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil || obj == nil {
		return nil
	}
	cleaned := sanitizeMetaMap(obj)
	out, err := json.Marshal(cleaned)
	if err != nil {
		return nil
	}
	return out
}

func sanitizeMetaMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		switch tv := v.(type) {
		case string:
			if len(tv) > maxCachedMetaDataURLLen && strings.HasPrefix(strings.ToLower(strings.TrimSpace(tv)), "data:") {
				continue
			}
			out[k] = tv
		case map[string]any:
			out[k] = sanitizeMetaMap(tv)
		default:
			out[k] = v
		}
	}
	return out
}

func (r *Runtime) backgroundCtx() context.Context {
	r.mu.RLock()
	ctx := r.rootCtx
	r.mu.RUnlock()
	if ctx != nil {
		return ctx
	}
	return context.Background()
}

func (r *Runtime) withWANTimeout(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	if d <= 0 {
		d = wanRequestTimeout
	}
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) <= d {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, d)
}

func (r *Runtime) upsertConvCache(conv contract.Conversation) {
	if strings.TrimSpace(conv.ID) == "" {
		return
	}
	r.mu.Lock()
	r.convCache[conv.ID] = conv
	if r.convListValid {
		replaced := false
		for i := range r.convListCache {
			if r.convListCache[i].ID == conv.ID {
				r.convListCache[i] = conv
				replaced = true
				break
			}
		}
		if !replaced {
			r.convListCache = append(r.convListCache, conv)
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) deleteConvCache(convID string) {
	r.mu.Lock()
	if r.history != nil {
		r.history.forget(convID)
	}
	delete(r.convCache, convID)
	delete(r.memberCache, convID)
	delete(r.memberFetchedAt, convID)
	delete(r.msgCache, convID)
	delete(r.msgFetchedAt, convID)
	delete(r.readCursorCache, convID)
	delete(r.readCursorValid, convID)
	for k := range r.threadReadCursorCache {
		if k.convID == convID {
			delete(r.threadReadCursorCache, k)
		}
	}
	if r.convListValid {
		filtered := r.convListCache[:0]
		for _, c := range r.convListCache {
			if c.ID != convID {
				filtered = append(filtered, c)
			}
		}
		r.convListCache = filtered
	}
	r.mu.Unlock()
}

func (r *Runtime) setConvListCache(convs []contract.Conversation) {
	r.mu.Lock()
	r.convListCache = slices.Clone(convs)
	r.convListValid = true
	r.convListFetchedAt = time.Now()
	for _, c := range convs {
		r.convCache[c.ID] = c
	}
	r.mu.Unlock()
}

func (r *Runtime) hasCachedConversation(convID string) bool {
	if strings.TrimSpace(convID) == "" {
		return false
	}
	r.mu.RLock()
	_, ok := r.convCache[convID]
	r.mu.RUnlock()
	return ok
}

func (r *Runtime) cachedConvList() ([]contract.Conversation, time.Time, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if !r.convListValid {
		return nil, time.Time{}, false
	}
	return slices.Clone(r.convListCache), r.convListFetchedAt, true
}

func (r *Runtime) cacheReadCursor(convID string, cur contract.ReadCursor) int64 {
	if strings.TrimSpace(convID) == "" {
		return cur.Seq
	}
	r.mu.Lock()
	if prev, ok := r.readCursorCache[convID]; ok && prev.Seq > cur.Seq {
		// Read cursors are strictly monotonic; never regress on stale/empty reads.
		cur.Seq = prev.Seq
	}
	r.readCursorCache[convID] = cur
	r.readCursorValid[convID] = true
	r.mu.Unlock()
	return cur.Seq
}

func (r *Runtime) cachedReadCursor(convID string) (contract.ReadCursor, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if !r.readCursorValid[convID] {
		return contract.ReadCursor{}, false
	}
	return r.readCursorCache[convID], true
}

func (r *Runtime) cacheThreadReadCursor(convID, rootID string, cur contract.ThreadReadCursor) int64 {
	convID = strings.TrimSpace(convID)
	rootID = strings.TrimSpace(rootID)
	if convID == "" || rootID == "" {
		return cur.Seq
	}
	key := threadCursorKey{convID: convID, rootID: rootID}
	r.mu.Lock()
	if prev, ok := r.threadReadCursorCache[key]; ok && prev.Seq > cur.Seq {
		cur.Seq = prev.Seq
	}
	cur.ConversationID = convID
	cur.RootID = rootID
	r.threadReadCursorCache[key] = cur
	r.mu.Unlock()
	return cur.Seq
}

func (r *Runtime) cachedThreadReadCursor(convID, rootID string) (contract.ThreadReadCursor, bool) {
	key := threadCursorKey{convID: strings.TrimSpace(convID), rootID: strings.TrimSpace(rootID)}
	if key.convID == "" || key.rootID == "" {
		return contract.ThreadReadCursor{}, false
	}
	r.mu.RLock()
	cur, ok := r.threadReadCursorCache[key]
	r.mu.RUnlock()
	return cur, ok
}

func (r *Runtime) advanceAllCachedThreadReadCursors(convID string, seq int64) {
	convID = strings.TrimSpace(convID)
	if convID == "" || seq <= 0 {
		return
	}
	r.mu.Lock()
	for k, cur := range r.threadReadCursorCache {
		if k.convID == convID && seq > cur.Seq {
			cur.Seq = seq
			r.threadReadCursorCache[k] = cur
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) cachedMessagesIfLoaded(convID string) ([]contract.Message, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	msgs, ok := r.msgCache[convID]
	if !ok {
		return nil, false
	}
	return slices.Clone(msgs), true
}

func (r *Runtime) upsertCachedMessage(msg contract.Message) {
	if strings.TrimSpace(msg.ConversationID) == "" || strings.TrimSpace(msg.ID) == "" {
		return
	}
	// msgCache stores the main channel/DM timeline only (matching ListMessages(convID, "")).
	// Never insert thread-only replies into msgCache or they would inflate main-timeline unread counts.
	if !isMainTimelineMessage(msg) {
		return
	}
	if msg.EditedAt != nil || msg.DeletedAt != nil {
		r.mu.RLock()
		history := r.history
		r.mu.RUnlock()
		if history != nil {
			history.forget(msg.ConversationID)
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	list, ok := r.msgCache[msg.ConversationID]
	if !ok {
		return
	}
	for i := range list {
		if list[i].ID == msg.ID {
			list[i] = msg
			r.msgCache[msg.ConversationID] = list
			r.msgFetchedAt[msg.ConversationID] = time.Now()
			return
		}
	}
	list = append(list, msg)
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Seq != list[j].Seq {
			return list[i].Seq < list[j].Seq
		}
		return list[i].CreatedAt.Before(list[j].CreatedAt)
	})
	r.msgCache[msg.ConversationID] = list
	r.msgFetchedAt[msg.ConversationID] = time.Now()
}

func (r *Runtime) cachedMembersFresh(convID string) ([]contract.Member, bool, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	members, ok := r.memberCache[convID]
	if !ok {
		return nil, false, false
	}
	ttl := directoryWarmFallbackTTL
	if r.mode == ModeLocal || r.connState == im.ConnConnected {
		ttl = directoryWarmConnectedTTL
	}
	fetchedAt := r.memberFetchedAt[convID]
	fresh := !fetchedAt.IsZero() && time.Since(fetchedAt) < ttl
	return slices.Clone(members), true, fresh
}

func (r *Runtime) directoryCacheTTL(snap runtimeSnapshot) time.Duration {
	if snap.mode == ModeLocal || snap.connState == im.ConnConnected {
		return directoryWarmConnectedTTL
	}
	return directoryWarmFallbackTTL
}

// directorySnapshot captures the data needed to project both /api/pa/channels
// and /api/im/conversations without holding any mutex across network I/O.
type directorySnapshot struct {
	convs []contract.Conversation
}

// ensureConversationsLoaded returns the conversation list from warm cache if
// available (scheduling an async refresh when stale), or performs a
// singleflight-coalesced fetch on cold start.
func (r *Runtime) ensureConversationsLoaded(ctx context.Context) ([]contract.Conversation, error) {
	snap := r.snapshot()
	if convs, fetchedAt, ok := r.cachedConvList(); ok {
		if time.Since(fetchedAt) > r.directoryCacheTTL(snap) && (snap.mode != ModeRemote || (!r.isAuthBlocked() && !r.isHeld())) {
			r.triggerDirectoryRefreshAsync(false)
		}
		return convs, nil
	}
	if snap.mode == ModeRemote && r.isAuthBlocked() {
		r.mu.RLock()
		fallback := make([]contract.Conversation, 0, len(r.convCache))
		for _, c := range r.convCache {
			fallback = append(fallback, c)
		}
		r.mu.RUnlock()
		if len(fallback) > 0 {
			return fallback, nil
		}
		return nil, r.authBlockedError()
	}
	val, err := r.sf.Do(ctx, "list-conversations", r.backgroundCtx(), func(bgCtx context.Context) (any, error) {
		callCtx, cancel := r.withWANTimeout(bgCtx, wanRequestTimeout)
		defer cancel()
		curSnap := r.snapshot()
		if curSnap.mode == ModeRemote && r.isAuthBlocked() {
			return nil, r.authBlockedError()
		}
		convs, err := curSnap.client.ListConversations(callCtx, curSnap.companyID)
		if err != nil {
			if curSnap.mode == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			}
			// Offline fallback from any previously cached conversations.
			r.mu.RLock()
			fallback := make([]contract.Conversation, 0, len(r.convCache))
			for _, c := range r.convCache {
				fallback = append(fallback, c)
			}
			r.mu.RUnlock()
			if len(fallback) > 0 {
				return fallback, nil
			}
			return nil, err
		}
		r.setConvListCache(convs)
		return convs, nil
	})
	if err != nil {
		return nil, err
	}
	convs, _ := val.([]contract.Conversation)
	return slices.Clone(convs), nil
}

// warmDirectoryData ensures conv list + per-conversation members (and
// optionally read cursors + messages for unread calculation) are populated in
// memory. When the cache is already warm, it returns immediately (< 1ms) and
// refreshes asynchronously if stale. On cold start, all missing per-conversation
// fetches run in parallel via a bounded worker pool (concurrency 8) coalesced
// through singleflight.
func (r *Runtime) warmDirectoryData(ctx context.Context, needUnread bool, limit int) ([]contract.Conversation, error) {
	joined := r.hostJoinedSet()
	if len(joined) == 0 {
		return []contract.Conversation{}, nil
	}
	snap := r.snapshot()
	// A members-only fetch or a shorter page cannot satisfy a caller that
	// needs persisted cursors for every visible conversation.
	scope := "members:"
	if needUnread {
		scope = "full:"
	}
	scope += strconv.Itoa(limit)
	if convs, fetchedAt, ok := r.cachedConvList(); ok {
		filtered := r.filterHostJoined(convs)
		if snap.mode == ModeRemote && (r.isAuthBlocked() || r.isHeld()) {
			return filtered, nil
		}
		missing := r.missingDirectoryConvs(filtered, needUnread, limit)
		if len(missing) == 0 {
			if time.Since(fetchedAt) > r.directoryCacheTTL(snap) {
				r.triggerDirectoryRefreshAsync(needUnread)
			}
			return filtered, nil
		}
		// Only fetch the missing joined conversations.
		_, err := r.sf.Do(ctx, "warm-missing-dir:"+scope, r.backgroundCtx(), func(bgCtx context.Context) (any, error) {
			r.fetchConvDetailsParallel(bgCtx, missing, needUnread, true)
			return nil, nil
		})
		return filtered, err
	}
	if snap.mode == ModeRemote && r.isAuthBlocked() {
		r.mu.RLock()
		fallback := make([]contract.Conversation, 0, len(r.convCache))
		seen := make(map[string]struct{}, len(r.convCache))
		for _, c := range r.convCache {
			fallback = append(fallback, c)
			seen[c.ID] = struct{}{}
		}
		r.mu.RUnlock()
		if localConvs, lErr := r.ListLocalConversations(ctx); lErr == nil {
			for _, lc := range localConvs {
				if _, ok := seen[lc.ID]; !ok {
					fallback = append(fallback, lc)
					seen[lc.ID] = struct{}{}
				}
			}
		}
		if len(fallback) > 0 {
			return r.filterHostJoined(fallback), nil
		}
		return nil, r.authBlockedError()
	}

	val, err := r.sf.Do(ctx, "cold-dir:"+scope, r.backgroundCtx(), func(bgCtx context.Context) (any, error) {
		curSnap := r.snapshot()
		if curSnap.mode == ModeRemote && r.isAuthBlocked() {
			return nil, r.authBlockedError()
		}
		listCtx, listCancel := r.withWANTimeout(bgCtx, wanRequestTimeout)
		convs, err := curSnap.client.ListConversations(listCtx, curSnap.companyID)
		listCancel()
		if err != nil {
			if curSnap.mode == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			}
			r.mu.RLock()
			fallback := make([]contract.Conversation, 0, len(r.convCache))
			for _, c := range r.convCache {
				fallback = append(fallback, c)
			}
			r.mu.RUnlock()
			if len(fallback) > 0 {
				return fallback, nil
			}
			return nil, err
		}
		r.setConvListCache(convs)

		curJoined := r.hostJoinedSet()
		active := make([]contract.Conversation, 0, len(convs))
		for _, c := range convs {
			if c.Archived || !curJoined[c.ID] {
				continue
			}
			active = append(active, c)
			if limit > 0 && len(active) >= limit {
				break
			}
		}
		r.fetchConvDetailsParallel(bgCtx, active, needUnread, true)
		return convs, nil
	})
	if err != nil {
		return nil, err
	}
	convs, _ := val.([]contract.Conversation)
	return r.filterHostJoined(convs), nil
}

func (r *Runtime) missingDirectoryConvs(convs []contract.Conversation, needUnread bool, limit int) []contract.Conversation {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var missing []contract.Conversation
	seen := 0
	for _, c := range convs {
		if c.Archived {
			continue
		}
		seen++
		members, hasMembers := r.memberCache[c.ID]
		needsMore := !hasMembers || len(members) == 0
		if needUnread && !needsMore {
			if !r.readCursorValid[c.ID] {
				needsMore = true
			} else if _, hasMsgs := r.msgCache[c.ID]; !hasMsgs && !r.readsPartsLocked(c.ID) {
				needsMore = true
			}
		}
		if needsMore {
			missing = append(missing, c)
		}
		if limit > 0 && seen >= limit {
			break
		}
	}
	return missing
}

type convFetchOp struct {
	convID string
	kind   uint8 // 0=members, 1=cursor, 2=messages
}

// fetchConvDetailsParallel fans out per-conversation member, read-cursor, and
// message fetches across a bounded task-level worker pool with tight per-call
// timeouts. When skipWarm is true, already-cached entries are skipped.
func (r *Runtime) fetchConvDetailsParallel(ctx context.Context, convs []contract.Conversation, needUnread bool, skipWarm bool) {
	if len(convs) == 0 {
		return
	}
	snap := r.snapshot()
	remoteBlocked := snap.mode == ModeRemote && (r.isAuthBlocked() || r.isHeld())
	ops := make([]convFetchOp, 0, len(convs)*3)

	r.mu.RLock()
	for _, c := range convs {
		if remoteBlocked && !r.localConvs[c.ID] {
			continue
		}
		if !skipWarm {
			ops = append(ops, convFetchOp{convID: c.ID, kind: 0})
			if needUnread {
				ops = append(ops, convFetchOp{convID: c.ID, kind: 1})
				if !r.readsPartsLocked(c.ID) {
					ops = append(ops, convFetchOp{convID: c.ID, kind: 2})
				}
			}
			continue
		}
		if _, ok := r.memberCache[c.ID]; !ok {
			ops = append(ops, convFetchOp{convID: c.ID, kind: 0})
		}
		if needUnread {
			if !r.readCursorValid[c.ID] {
				ops = append(ops, convFetchOp{convID: c.ID, kind: 1})
			}
			if _, ok := r.msgCache[c.ID]; !ok && !r.readsPartsLocked(c.ID) {
				ops = append(ops, convFetchOp{convID: c.ID, kind: 2})
			}
		}
	}
	r.mu.RUnlock()

	if len(ops) == 0 {
		return
	}

	runBounded(ctx, len(ops), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
		op := ops[idx]
		if snap.mode == ModeRemote && (r.isAuthBlocked() || r.isHeld()) && !r.isLocalConversation(workCtx, op.convID) {
			return
		}
		callCtx, cancel := r.withWANTimeout(workCtx, wanRequestTimeout)
		defer cancel()
		switch op.kind {
		case 0:
			if members, err := snap.client.ListMembers(callCtx, op.convID); err == nil {
				r.cacheMembers(op.convID, members)
			} else if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			}
		case 1:
			if cur, err := snap.client.GetReadCursor(callCtx, op.convID, snap.owner.ID); err == nil {
				r.cacheReadCursor(op.convID, cur)
			} else if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			} else if isContractNotFound(err) {
				// Mark valid with seq=0 on not-found so we don't repeatedly re-fetch empty cursors,
				// while avoiding poisoning readCursorValid on transient network errors.
				r.cacheReadCursor(op.convID, contract.ReadCursor{ConversationID: op.convID, MemberID: snap.owner.ID})
			}
		case 2:
			if msgs, err := snap.client.ListMessages(callCtx, op.convID, ""); err == nil {
				r.cacheMessages(op.convID, msgs)
			} else if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
			}
		}
	})
}

func (r *Runtime) triggerDirectoryRefreshAsync(includeUnread bool) {
	if r.Mode() == ModeRemote && (r.isAuthBlocked() || r.isHeld()) {
		return
	}
	go func() {
		bgCtx := r.backgroundCtx()
		if bgCtx.Err() != nil {
			return
		}
		_, _ = r.sf.Do(bgCtx, "bg-dir-refresh", bgCtx, func(runCtx context.Context) (any, error) {
			snap := r.snapshot()
			if snap.mode == ModeRemote && (r.isAuthBlocked() || r.isHeld()) {
				return nil, nil
			}
			listCtx, listCancel := r.withWANTimeout(runCtx, wanRequestTimeout)
			convs, err := snap.client.ListConversations(listCtx, snap.companyID)
			listCancel()
			if err != nil {
				if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
					r.tripAuthFailure(err)
				}
				return nil, err
			}
			prevConvs, _, hadPrev := r.cachedConvList()
			r.setConvListCache(convs)
			curJoined := r.hostJoinedSet()
			active := make([]contract.Conversation, 0, len(convs))
			for _, c := range convs {
				if !c.Archived && curJoined[c.ID] {
					active = append(active, c)
				}
			}
			r.fetchConvDetailsParallel(runCtx, active, includeUnread, false)
			if !hadPrev || convListsDiffer(r.filterHostJoined(prevConvs), r.filterHostJoined(convs)) {
				r.emitChanged("conversations", "")
			}
			return nil, nil
		})
	}()
}

func convListsDiffer(a, b []contract.Conversation) bool {
	if len(a) != len(b) {
		return true
	}
	byID := make(map[string]contract.Conversation, len(a))
	for _, c := range a {
		byID[c.ID] = c
	}
	for _, c := range b {
		old, ok := byID[c.ID]
		if !ok || old.Name != c.Name || old.Topic != c.Topic || old.Archived != c.Archived || old.Kind != c.Kind {
			return true
		}
	}
	return false
}

func (r *Runtime) triggerMembersRefreshAsync(convID string) {
	if strings.TrimSpace(convID) == "" {
		return
	}
	if r.Mode() == ModeRemote && (r.isAuthBlocked() || r.isHeld()) {
		return
	}
	go func() {
		bgCtx := r.backgroundCtx()
		if bgCtx.Err() != nil {
			return
		}
		_, _ = r.sf.Do(bgCtx, "bg-members:"+convID, bgCtx, func(runCtx context.Context) (any, error) {
			snap := r.snapshot()
			if snap.mode == ModeRemote && (r.isAuthBlocked() || r.isHeld()) {
				return nil, nil
			}
			callCtx, cancel := r.withWANTimeout(runCtx, wanRequestTimeout)
			defer cancel()
			members, err := snap.client.ListMembers(callCtx, convID)
			if err != nil {
				if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
					r.tripAuthFailure(err)
				}
				return nil, err
			}
			r.cacheMembers(convID, members)
			return members, nil
		})
	}()
}

func (r *Runtime) triggerRemoteMembersRefreshAsync() {
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil || r.isAuthBlocked() || r.isHeld() {
		return
	}
	r.mu.RLock()
	lastAttempt := r.lastRemoteAttemptAt
	lastFailed := r.lastRemoteFailed
	r.mu.RUnlock()
	gap := remoteDirMinRefreshGap
	if lastFailed {
		gap = remoteDirFailureBackoff
	}
	if !lastAttempt.IsZero() && time.Since(lastAttempt) < gap {
		return
	}
	go func() {
		bgCtx := r.backgroundCtx()
		if bgCtx.Err() != nil || r.isAuthBlocked() || r.isHeld() {
			return
		}
		if _, changed, err := r.syncRemoteMembersWithDiff(bgCtx); err == nil && changed {
			r.emitChanged("member", "")
		}
	}()
}

func (r *Runtime) triggerReconcileBotsAsync() {
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil || !r.canAttemptBotReconcile() {
		return
	}
	go func() {
		bgCtx := r.backgroundCtx()
		if bgCtx.Err() != nil || !r.canAttemptBotReconcile() {
			return
		}
		_, _ = r.sf.Do(bgCtx, "bg-reconcile-bots", bgCtx, func(runCtx context.Context) (any, error) {
			if !r.canAttemptBotReconcile() {
				return nil, nil
			}
			callCtx, cancel := r.withWANTimeout(runCtx, 10*time.Second)
			defer cancel()
			r.publishOrReconcileBots(callCtx, nil)
			return nil, nil
		})
	}()
}

// syncRemoteMembersFast returns cached remote members immediately when a recent
// remote sync failed (within remoteDirFailureBackoff) or auth is circuit-broken,
// otherwise executes a singleflight-coalesced compact bot-first sync capped by
// remoteMembersBotTimeout.
func (r *Runtime) syncRemoteMembersFast(ctx context.Context) ([]RemoteMemberInfo, error) {
	snap := r.snapshot()
	if snap.mode != ModeRemote || snap.companyClient == nil || r.isAuthBlocked() || r.isHeld() {
		return r.listRemoteMembersSnapshot(), nil
	}
	r.mu.RLock()
	inFailureBackoff := r.lastRemoteFailed && !r.lastRemoteAttemptAt.IsZero() && time.Since(r.lastRemoteAttemptAt) < remoteDirFailureBackoff
	r.mu.RUnlock()
	if inFailureBackoff {
		return r.listRemoteMembersSnapshot(), nil
	}
	return r.SyncRemoteMembers(ctx)
}
