package parequest

import (
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// State is where the answer to a message stands.
type State string

const (
	Received  State = "received"     // stored, not handed over yet
	Queued    State = "main_queued"  // being handed over, waiting for the next try, or in the session's queue
	Running   State = "main_running" // in a turn of System 2
	Posting   State = "posting"      // the turn is over, its text is due
	Held      State = "held"         // waits until the assistant may work again
	Done      State = "done"
	Merged    State = "merged"  // answered together with MergedInto
	Failed    State = "failed"  // Retry opens it again
	Expired   State = "expired" // too old to be sent by itself; Retry opens it again
	Cancelled State = "cancelled"
)

// Reasons of a state.
const (
	Paused = "paused" // held
	Quota  = "quota"
	Lock   = "lock"

	TooOld = "too_old" // expired

	NotDelivered  = "not_delivered"  // failed: the agent surely didn't get it
	TooOften      = "too_often"      // Gian stopped several times while handing it over
	UnknownResult = "unknown_result" // the agent may have got it
	TurnFailed    = "turn_failed"
	NoReply       = "no_reply"     // read in a turn that wasn't about it, and not answered there
	PostFailed    = "post_failed"  // the answer exists; the next start posts it
	PostRefused   = "post_refused" // the answer exists, but the messenger doesn't take it there

	TurnStopped = "stopped" // cancelled
)

// Interrupted is the error of a turn that a start of Gian found still running.
const Interrupted = "host restarted while turn was running"

// States of the acknowledgement.
const (
	AckOpen    = "open"
	AckSent    = "sent"
	AckSkipped = "skipped"
)

const (
	noticeDue  = "due"
	noticeSent = "sent"
)

const (
	FrontLimit = 10 * time.Second // System 1 has this long after the message was stored
	AckGap     = 30 * time.Second // quick messages in a row get one acknowledgement

	MaxAge       = time.Hour                             // what was older when Gian started is not sent by itself
	MaxHandovers = imwake.MaxAttempts                    // see handovers in the table
	PostFor      = 7 * 24 * time.Hour                    // how long after its turn an answer is still posted by itself
	keepFinished = 30 * 24 * time.Hour                   // then Retry is no longer offered
	timeLayout   = "2006-01-02T15:04:05.000000000Z07:00" // sorts as text; the same as in im_wakes
)

// The waits before the next try. After the last one the request fails.
var (
	SendRetries = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}
	PostRetries = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second}
)

// Event is something that happened to a request.
type Event string

const (
	evCreated    Event = "created"
	evHandOver   Event = "handed over"
	evReturned   Event = "hand-over returned"
	evReserved   Event = "turn reserved"
	evSaid       Event = "explicit message"
	evCompleted  Event = "turn completed"
	evFailed     Event = "turn failed"
	evStopped    Event = "turn stopped"
	evPosted     Event = "answer posted"
	evPostFailed Event = "answer not posted"
	evFrontText  Event = "System 1's text"
	evFrontEnd   Event = "System 1's limit"
	evHeld       Event = "held"
	evResumed    Event = "resumed"
	evRetry      Event = "Retry"
	evQueue      Event = "queue changed"
	evRemoved    Event = "removed by the owner"
	evDeleted    Event = "message or assistant deleted"
	evStart      Event = "Host start"
	evMoved      Event = "moved from im_wakes"
)

// recorded is what the record of a hand-over can make of a request, see follow.
var recorded = []State{Queued, Running, Failed, Expired, Cancelled}

// changes is the state machine: what each event may do to a request in each state. Whatever isn't
// listed is refused, see save. The test of this package reads the same table.
var changes = map[Event]map[State][]State{
	evCreated: {"": {Received, Held, Expired}},
	evMoved:   {"": {Received, Queued, Held, Running}},

	evHandOver: {
		Received: {Queued},
		// If the saved delivery turns out to exist, the request follows it instead of being sent twice.
		Queued: recorded,
	},
	evReturned: {Queued: recorded, Running: recorded},
	evReserved: {
		Queued:  {Running},
		Running: {Running}, // the queue tries again after the agent refused the first turn
		// The owner sent a message from the queue that Gian had set aside.
		Expired: {Running},
		Failed:  {Running},
		// Its message was deleted, but its turn may still answer others.
		Cancelled: {Cancelled},
	},
	evSaid: {Queued: {Queued}, Running: {Running}, Posting: {Posting}},

	evCompleted: {Running: {Posting, Done, Merged, Failed}},
	// Posting: what the agent had written by then goes out first, as it always did.
	evFailed:     {Running: {Posting, Queued, Failed, Merged}},
	evStopped:    {Running: {Posting, Cancelled}},
	evPosted:     {Posting: {Done, Failed, Cancelled}},
	evPostFailed: {Posting: {Posting, Failed, Cancelled}},

	evFrontText: {Received: {Received}, Queued: {Queued}, Running: {Running}},
	evFrontEnd:  {Received: {Received}, Queued: {Queued}, Running: {Running}},

	evHeld:    {Received: {Held}, Queued: {Held}},
	evResumed: {Held: {Queued}},
	evRetry:   {Failed: {Posting, Queued}, Expired: {Queued}},
	evQueue:   {Queued: recorded, Running: {Failed}}, // Failed: the turn was deleted with its session
	evRemoved: {Received: {Cancelled}, Queued: {Cancelled}, Held: {Cancelled}},
	evDeleted: {
		Received: {Cancelled}, Queued: {Cancelled}, Held: {Cancelled}, Running: {Cancelled}, Posting: {Cancelled},
		// It takes over from its deleted head, or it is deleted itself and leaves the group: a Retry
		// sends the group again.
		Merged: {Queued, Held, Running, Posting, Cancelled},
	},
	evStart: {
		Received: {Expired},
		Queued:   recorded,
		Running:  append([]State{Done}, recorded...),
		Posting:  {Posting, Failed, Cancelled},
		Failed:   {Posting},
	},
}

var (
	// ErrRefused means that the request is in a state in which this can't happen. Nothing was changed.
	ErrRefused  = errors.New("the request doesn't allow this now")
	ErrNotFound = errors.New("request not found")
)

func allowed(ev Event, from, to State) error {
	if slices.Contains(changes[ev][from], to) {
		return nil
	}
	return fmt.Errorf("%w: %s, from %q to %q", ErrRefused, ev, from, to)
}

// finished reports whether nothing happens to a request by itself any more.
func (s State) finished() bool {
	switch s {
	case Done, Merged, Failed, Expired, Cancelled:
		return true
	}
	return false
}

// takesAck reports whether an acknowledgement still makes sense.
func (s State) takesAck() bool { return s == Received || s == Queued || s == Running }
