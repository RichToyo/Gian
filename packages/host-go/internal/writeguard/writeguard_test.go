package writeguard

import (
	"context"
	"database/sql"
	"sync"
	"testing"
)

func TestWriteGuardEarlyReleaseDoesNotUnlockNextWriter(t *testing.T) {
	var mu sync.Mutex
	func() {
		release := Lock(&mu)
		defer release()
		release()
		if !mu.TryLock() {
			t.Fatal("early release failed")
		}
	}()
	if mu.TryLock() {
		t.Fatal("deferred release unlocked the next writer")
	}
	mu.Unlock()
}

func TestWriteGuardReleasesOnPanic(t *testing.T) {
	for name, run := range map[string]func(*sync.Mutex){
		"transaction": func(mu *sync.Mutex) { release := Lock(mu); defer release(); panic("interrupted") },
		"statement":   func(mu *sync.Mutex) { var db *sql.DB; _, _ = Exec(context.Background(), mu, db, "SELECT 1") },
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			defer func() {
				if recover() == nil {
					t.Fatal("expected panic to propagate")
				}
				if !mu.TryLock() {
					t.Fatal("writer still locked")
				}
				mu.Unlock()
			}()
			run(&mu)
		})
	}
}

func TestWriteGuardUnusedScopeLeavesOwnerLocked(t *testing.T) {
	var mu sync.Mutex
	mu.Lock()
	func() {
		scope := NewScope(&mu)
		defer scope.Unlock()
	}()
	if mu.TryLock() {
		t.Fatal("unused scope released another writer")
	}
	mu.Unlock()
}
