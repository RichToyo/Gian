package slackbridge

import (
	"sync"
	"time"
)

// testClock only moves when a test says so.
type testClock struct {
	mu     sync.Mutex
	now    time.Time
	timers map[int]testTimer
	nextID int
	waits  []time.Duration
}

type testTimer struct {
	at   time.Time
	fire chan time.Time
}

func newTestClock() *testClock {
	return &testClock{now: time.Now(), timers: make(map[int]testTimer)}
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) After(d time.Duration) (<-chan time.Time, func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := c.nextID
	c.nextID++
	timer := testTimer{at: c.now.Add(d), fire: make(chan time.Time, 1)}
	c.timers[id] = timer
	c.waits = append(c.waits, d)
	return timer.fire, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.timers, id)
	}
}

// step moves to the next timer, if somebody waits for one.
func (c *testClock) step() {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := -1
	for id, timer := range c.timers {
		if next < 0 || timer.at.Before(c.timers[next].at) {
			next = id
		}
	}
	if next < 0 {
		return
	}
	if at := c.timers[next].at; at.After(c.now) {
		c.now = at
	}
	c.timers[next].fire <- c.now
	delete(c.timers, next)
}

func (c *testClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func (c *testClock) sleeping() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.timers)
}

func (c *testClock) recordedWaits() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]time.Duration(nil), c.waits...)
}

func (c *testClock) use(m *Manager) { m.clock = c }
