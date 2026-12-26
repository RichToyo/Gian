package pa

// EventDeliveryRunning and EventDeliveryIdle let tests wait for the background delivery.
func EventDeliveryRunning(e *Engine) bool {
	e.outbox.mu.Lock()
	defer e.outbox.mu.Unlock()
	return e.outbox.running
}

func EventDeliveryIdle(e *Engine) bool {
	e.outbox.mu.Lock()
	defer e.outbox.mu.Unlock()
	for _, b := range e.outbox.bots {
		if b.sending {
			return false
		}
	}
	return len(e.outbox.due) == 0 && e.outbox.active == 0
}
