package bus

import (
	"sync"
	"sync/atomic"
	"time"
)

// TopicWildcard subscribes to every event published on the bus.
const TopicWildcard = "*"

// Event is a typed domain notification dispatched over the in-process bus.
type Event struct {
	Topic     string
	SessionID string
	Payload   any
	Timestamp time.Time
}

type subscriber struct {
	id    uint64
	topic string
	ch    chan Event
}

// Bus is a thread-safe, non-blocking pub/sub event bus.
// Slow subscribers have events dropped rather than stalling publishers.
type Bus struct {
	mu      sync.RWMutex
	nextID  uint64
	closed  bool
	byTopic map[string]map[uint64]*subscriber
	dropped atomic.Uint64
}

// New creates a new event bus instance.
func New() *Bus {
	return &Bus{
		byTopic: make(map[string]map[uint64]*subscriber),
	}
}

// Subscribe registers a buffered channel for a specific topic or TopicWildcard.
// Calling the returned unsubscribe function removes the subscriber and closes its channel.
func (b *Bus) Subscribe(topic string, bufferSize int) (<-chan Event, func()) {
	if bufferSize <= 0 {
		bufferSize = 64
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		ch := make(chan Event)
		close(ch)
		return ch, func() {}
	}
	b.nextID++
	sub := &subscriber{
		id:    b.nextID,
		topic: topic,
		ch:    make(chan Event, bufferSize),
	}
	if b.byTopic[topic] == nil {
		b.byTopic[topic] = make(map[uint64]*subscriber)
	}
	b.byTopic[topic][sub.id] = sub
	b.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			b.mu.Lock()
			if subs := b.byTopic[sub.topic]; subs != nil {
				if _, exists := subs[sub.id]; exists {
					delete(subs, sub.id)
					if len(subs) == 0 {
						delete(b.byTopic, sub.topic)
					}
					close(sub.ch)
				}
			}
			b.mu.Unlock()
		})
	}
	return sub.ch, unsub
}

// Publish fans out ev to matching topic and wildcard subscribers without blocking.
func (b *Bus) Publish(ev Event) {
	if ev.Timestamp.IsZero() {
		ev.Timestamp = time.Now().UTC()
	}

	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return
	}
	deliver := func(subs map[uint64]*subscriber) {
		for _, sub := range subs {
			select {
			case sub.ch <- ev:
			default:
				b.dropped.Add(1)
			}
		}
	}
	if subs := b.byTopic[ev.Topic]; len(subs) > 0 {
		deliver(subs)
	}
	if ev.Topic != TopicWildcard {
		if subs := b.byTopic[TopicWildcard]; len(subs) > 0 {
			deliver(subs)
		}
	}
	b.mu.RUnlock()
}

// Dropped returns the cumulative count of events dropped due to full subscriber buffers.
func (b *Bus) Dropped() uint64 {
	return b.dropped.Load()
}

// Close closes all active subscriber channels and prevents future publishes.
func (b *Bus) Close() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	for topic, subs := range b.byTopic {
		for id, sub := range subs {
			close(sub.ch)
			delete(subs, id)
		}
		delete(b.byTopic, topic)
	}
	b.mu.Unlock()
}
