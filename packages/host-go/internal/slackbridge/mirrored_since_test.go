package slackbridge

import (
	"testing"
	"time"
)

func TestMirroredSince(t *testing.T) {
	store := newTestManager(t, newTestHostAdapter(t), newMockSlackServer(t)).Store()
	if _, yes, err := store.MirroredSince("conv-1"); yes || err != nil {
		t.Fatalf("a channel that isn't mirrored: %v, %v", yes, err)
	}
	before := time.Now()
	if err := store.SetChannelMap("conv-1", "C0EXAMPLE1"); err != nil {
		t.Fatal(err)
	}
	since, yes, err := store.MirroredSince("conv-1")
	if err != nil || !yes || since.Before(before.Add(-time.Second)) || since.After(time.Now()) {
		t.Fatalf("mirrored since %v, %v, %v", since, yes, err)
	}
	if err := store.SetChannelMap("conv-1", "C0EXAMPLE1"); err != nil { // the bridge says so again at each start
		t.Fatal(err)
	}
	if again, _, _ := store.MirroredSince("conv-1"); !again.Equal(since) {
		t.Errorf("a new start made it %v", again)
	}
	if err := store.DeleteChannelMapBySlackChannel("C0EXAMPLE1"); err != nil {
		t.Fatal(err)
	}
	if _, yes, _ := store.MirroredSince("conv-1"); yes {
		t.Error("still mirrored after it was taken off")
	}
}
