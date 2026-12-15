package storage

import "context"

// Store exposes the clean repository boundaries and lifecycle hooks for storage backends.
type Store interface {
	Settings() SettingsRepo
	Workspaces() WorkspaceRepo
	Agents() AgentRepo
	Sessions() SessionRepo
	Inbox() InboxRepo
	Search() SearchRepo
	// ReadSnapshot reads config, workspaces, active sessions, agent count, and pending
	// inbox projection inside a single consistent read-only database transaction.
	ReadSnapshot(ctx context.Context, inboxLimit int) (ConsistentSnapshot, error)
	// MessagesBadgeCount computes the shared Messages Dock badge count from live
	// sessions and PA bots/asks matching packages/shared/src/messages-badge.ts (P2-4).
	MessagesBadgeCount(ctx context.Context) (int, error)
	Checkpoint(ctx context.Context) error
	Close() error
}

type SettingsRepo interface {
	Load(ctx context.Context) (SystemConfig, error)
	Patch(ctx context.Context, updates map[string]any) (SystemConfig, error)
	GetRaw(ctx context.Context, key string) (string, bool, error)
	SetRaw(ctx context.Context, key, value string) error
}

type WorkspaceRepo interface {
	Create(ctx context.Context, ws Workspace) (Workspace, error)
	Get(ctx context.Context, id string) (Workspace, error)
	List(ctx context.Context) ([]Workspace, error)
	// Update atomically updates name/pinned inside a write transaction.
	// If expectedRevision > 0, enforces optimistic concurrency (ErrConflict on mismatch).
	Update(ctx context.Context, id string, name *string, pinned *bool, expectedRevision int) (Workspace, error)
	Reorder(ctx context.Context, ids []string) error
	Delete(ctx context.Context, id string) error
}

type AgentRepo interface {
	Create(ctx context.Context, agent Agent) (Agent, error)
	Get(ctx context.Context, id string) (Agent, error)
	List(ctx context.Context) ([]Agent, error)
	Update(ctx context.Context, agent Agent) (Agent, error)
	Delete(ctx context.Context, id string) error
}

type SessionRepo interface {
	Create(ctx context.Context, session Session) (Session, error)
	Get(ctx context.Context, id string) (Session, error)
	List(ctx context.Context, filter SessionArchiveFilter) ([]Session, error)
	// Update atomically updates a session inside a write transaction.
	// When session.Revision > 0, enforces optimistic revision matching (ErrConflict on mismatch).
	Update(ctx context.Context, session Session) (Session, error)
	// SetArchived toggles archived state inside a write transaction.
	// When expectedRevision > 0, enforces optimistic revision matching (ErrConflict on mismatch).
	SetArchived(ctx context.Context, id string, archived bool, expectedRevision int) (Session, error)
	Reorder(ctx context.Context, ids []string) error
	Delete(ctx context.Context, id string) error
}

type InboxRepo interface {
	Upsert(ctx context.Context, item InboxItemPublic) error
	Snapshot(ctx context.Context, limit int) (InboxSyncSnapshot, error)
	LookupAttentionControl(ctx context.Context, refs []AttentionLookupRef) ([]AttentionControlItem, error)
}

type SearchRepo interface {
	Upsert(ctx context.Context, doc SearchDocument) error
	Delete(ctx context.Context, documentID string) error
	Query(ctx context.Context, q SearchQuery) ([]SearchHit, string, error)
}
