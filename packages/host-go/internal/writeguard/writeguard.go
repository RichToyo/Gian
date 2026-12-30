// Package writeguard scopes host writer locks to database operations.
package writeguard

import (
	"context"
	"database/sql"
	"sync"
)

// Scope tracks ownership for one operation in one goroutine. Unlock is safe
// to defer before validation and to call again after an early release.
type Scope struct {
	mu   *sync.Mutex
	held bool
}

func NewScope(mu *sync.Mutex) *Scope { return &Scope{mu: mu} }

func (s *Scope) Lock() {
	s.mu.Lock()
	s.held = true
}

func (s *Scope) Unlock() {
	if s.held {
		s.held = false
		s.mu.Unlock()
	}
}

// Lock returns an idempotent release function. Defer it immediately, then
// release explicitly before publishing events or calling back into the host.
func Lock(mu *sync.Mutex) func() {
	scope := NewScope(mu)
	scope.Lock()
	return scope.Unlock
}

// Exec serializes a single statement without holding the lock during follow-up work.
func Exec(ctx context.Context, mu *sync.Mutex, db *sql.DB, query string, args ...any) (sql.Result, error) {
	mu.Lock()
	defer mu.Unlock()
	return db.ExecContext(ctx, query, args...)
}
