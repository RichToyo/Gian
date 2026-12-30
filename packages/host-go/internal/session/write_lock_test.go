package session

import (
	"context"
	"sync"
	"testing"
)

func TestRotateIdleBotSessionReleasesWriterOnCommitPanic(t *testing.T) {
	m := &Manager{attachOps: make(map[string]*sync.Mutex), sessionOps: make(map[string]*sync.Mutex)}
	func() {
		defer func() {
			if got := recover(); got != "commit failed" {
				t.Fatalf("unexpected panic: %v", got)
			}
		}()
		_ = m.RotateIdleBotSession(context.Background(), "bot", func() error { panic("commit failed") })
	}()
	if !m.writeMu.TryLock() {
		t.Fatal("writer remained locked after panic")
	}
	m.writeMu.Unlock()
}
