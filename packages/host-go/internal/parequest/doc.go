// Package parequest keeps the promise that a message to an assistant is answered once. Every
// message is a request from the moment it is stored until its answer is in the conversation, and
// each step is recorded in the table pa_requests before or right after it is taken, so a crash
// loses nothing and repeats nothing. It knows no agent, no messenger and no text.
//
//	received ─> main_queued ─> main_running ─> posting ─> done
//	               │  ^             │
//	             held ┘             └> merged, failed, cancelled        expired: too old to be sent by itself
//
// Which event may do what is one table, changes in states.go. Two systems share a request: System 2
// is the assistant itself and gives the answer; System 1 may only write a short acknowledgement
// before it. The acknowledgement is a slot of the request, not a state: open, then sent or skipped.
// It opens only when a request is created, and any message of System 2 in the thread closes it.
//
// Two types do everything. Store records what happened. Poster is the only way to post.
//
// The flow of a message (plan step 3), one lane per assistant:
//
//	created := store.Create(message)          // then the read position moves and picked_up shows
//	r, send := store.HandOver(created.ID)     // names the delivery; send store.Group(r.ID) with it
//	  store.TurnReserved(...)                 // from the session manager's hook, before the agent sees it
//	  store.Sent(r.ID)                        // the call returned; the store finds out what it means
//	  store.SendFailed(r.ID, err)             // the same, with an error
//	  store.Hold(r.ID, reason) / Resume       // the assistant is paused or out of quota
//	poster.Say(...)                           // every message the assistant sends itself
//	again := poster.Settle(bot)               // a turn ended, a call returned, the queue changed, or it is time again
//	store.Waiting(bot)                        // what to hand over next, and when
//
// At a start, after the session manager has cleaned up and before anything is sent: MoveWakes,
// Start, then Settle and Waiting for each assistant.
//
// System 1 (steps 6 and 7) starts together with HandOver if created.Ack is AckOpen. Its text goes
// to poster.Acknowledge; when it fails, or at created.FrontDue, call store.SkipAck. Only Poster.AckDelivered
// can tell System 2 that an acknowledgement was actually posted.
//
// Retry (step 8) is store.Retry with the epoch the owner saw, then the same as after a start.
package parequest
