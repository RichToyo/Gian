package main

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Random days of a real Host: messages, pauses, deletions and Retry, agents that hang or fail, and
// Gian is killed or closed again and again. In the end every message has its one reply. This runs
// for some seconds; GIAN_TEST_RANDOM_SECONDS lets it go on. A failure names its seed, but the order
// in which the processes get their turn isn't the same another time.
func TestRandomDaysOfTheRealHost(t *testing.T) {
	limit := 8 * time.Second
	if n, err := strconv.Atoi(os.Getenv("GIAN_TEST_RANDOM_SECONDS")); err == nil {
		limit = time.Duration(n) * time.Second
	}
	seed, days := uint64(time.Now().UnixNano()), 0
	if n, err := strconv.ParseUint(os.Getenv("GIAN_TEST_RANDOM_SEED"), 10, 64); err == nil {
		seed = n
	}
	for start := time.Now(); days < 2 || time.Since(start) < limit; days++ {
		switching := days%2 == 1 // the owner changes the setting all the time
		if !t.Run(fmt.Sprintf("switching=%v/seed=%d", switching, seed), func(t *testing.T) {
			(&day{Rand: rand.New(rand.NewPCG(seed, 90)), switching: switching}).run(t)
		}) {
			return
		}
		seed++
	}
	t.Logf("%d days", days)
}

type day struct {
	*rand.Rand
	*hostProcess
	switching bool
	bots      []place // an assistant and its conversation
	channel   string
	sent      []*randomMessage
	mu        sync.Mutex
	log       []string
}

type place struct{ bot, conv string }

type randomMessage struct {
	word, id, conv string
	bots           int
	deleted        bool
}

func (d *day) note(format string, args ...any) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.log = append(d.log, fmt.Sprintf(format, args...))
}

func (d *day) run(t *testing.T) {
	h := newRequestHost(t)
	for _, name := range []string{"Ada", "Ben"} {
		bot, conv := h.assistant(name)
		h.say(conv, "q-first", "") // the first turn gets the latest messages in addition
		h.answered(conv, "", "answer q-first")
		d.bots = append(d.bots, place{bot.ID, conv})
	}
	ada, _ := h.m45.PA.GetBot(t.Context(), d.bots[0].bot)
	ben, _ := h.m45.PA.GetBot(t.Context(), d.bots[1].bot)
	d.channel = h.channel("work", ada, ben)
	h.quit()
	_ = os.Remove(filepath.Join(h.root, "agent", "messages"))
	d.hostProcess = &hostProcess{imHost: h}
	defer func() {
		if t.Failed() {
			if keep := os.Getenv("GIAN_TEST_RANDOM_KEEP"); keep != "" {
				d.kill()
				_ = os.CopyFS(filepath.Join(keep, filepath.Base(t.Name())), os.DirFS(h.root))
			}
			t.Log(strings.Join(d.log, "\n"))
		}
	}()
	for range 5 {
		d.open(!d.switching || d.IntN(2) == 0)
		for range 3 + d.IntN(12) {
			d.act()
		}
		if d.IntN(4) == 0 {
			d.note("quit")
			_ = d.cmd.Process.Signal(syscall.SIGTERM)
			_ = d.cmd.Wait()
		} else {
			d.note("kill")
			d.kill()
		}
	}
	d.release()
	d.open(true)
	for _, b := range d.bots {
		d.pause(b.bot, false)
	}
	d.check()
}

func (d *day) open(on bool) {
	db := d.file("gian-v2.db")
	if _, err := db.Exec(`INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)`, requestPathKey, fmt.Sprint(on)); err != nil {
		d.Fatal(err)
	}
	_ = db.Close()
	d.note("start, requests %v", on)
	d.hostProcess = d.spawn()
}

func (d *day) pause(bot string, on bool) {
	d.note("paused %v: %s", on, bot[:4])
	call := func() {
		if status, answer, err := d.call("POST", "/api/pa/bots/"+bot+"/pause", map[string]any{"paused": on}); err != nil || status != http.StatusOK {
			d.note("pause: %d %s %v", status, answer, err)
		}
	}
	if d.switching && d.cmd.ProcessState == nil && !d.released() { // the older way waits for the agent here
		go call()
		time.Sleep(20 * time.Millisecond)
		return
	}
	call()
}

func (d *day) released() bool {
	_, err := os.Stat(filepath.Join(d.root, "agent", "release"))
	return err == nil
}

// act does one random thing.
func (d *day) act() {
	switch what := d.IntN(100); {
	case what < 45:
		m := &randomMessage{word: fmt.Sprintf("q-n%dx", len(d.sent)), bots: 1}
		b := d.IntN(2)
		body := map[string]any{"body": m.word + []string{"", "", "", " q-hold", " q-hang", " q-fails", " q-lost"}[d.IntN(7)]}
		if m.conv = d.bots[b].conv; d.IntN(3) == 0 {
			m.conv = d.channel
			mentions := []string{"bot_" + d.bots[b].bot}
			if d.IntN(2) == 0 {
				mentions, m.bots = append(mentions, "bot_"+d.bots[1-b].bot), 2
			}
			body["mentions"] = mentions
		}
		if before := d.sent; len(before) > 0 && d.IntN(3) == 0 {
			if root := before[d.IntN(len(before))]; root.conv == m.conv && !root.deleted {
				body["root_id"] = root.id
			}
		}
		status, answer, err := d.call("POST", "/api/im/conversations/"+m.conv+"/messages", body)
		var res struct {
			Message struct {
				ID string `json:"id"`
			} `json:"message"`
		}
		if json.Unmarshal(answer, &res); err != nil || res.Message.ID == "" {
			// A thread in a thread, for example.
			d.note("not sent: %v: %d %s %v", body, status, answer, err)
			return
		}
		m.id = res.Message.ID
		d.sent = append(d.sent, m)
		d.note("send %v to %s", body, m.conv[12:20])
	case what < 53:
		d.pause(d.bots[d.IntN(2)].bot, d.IntN(2) == 0)
	case what < 63:
		d.note("release")
		d.release()
	case what < 73:
		d.note("hold")
		_ = os.Remove(filepath.Join(d.root, "agent", "release"))
	case what < 78 && len(d.sent) > 0:
		m := d.sent[d.IntN(len(d.sent))]
		d.note("delete %s", m.word)
		m.deleted = true
		_, _, _ = d.call("DELETE", "/api/im/conversations/"+m.conv+"/messages/"+m.id, nil)
	case what < 88 && !d.switching:
		if failed := strings.Fields(d.read("gian-v2.db", `SELECT id || ' ' || epoch FROM pa_requests WHERE state = 'failed' ORDER BY random() LIMIT 1`)); len(failed) == 2 {
			epoch, _ := strconv.Atoi(failed[1])
			status, answer, _ := d.call("POST", "/api/pa/requests/"+failed[0]+"/retry", map[string]any{"epoch": epoch})
			d.note("retry %v: %d %s", failed, status, answer)
		}
	default:
		time.Sleep(time.Duration(d.IntN(150)) * time.Millisecond)
	}
}

func (d *day) check() {
	requests := func() string {
		return d.read("gian-v2.db", `SELECT json_object('id', r.id, 'message', r.message_id, 'bot', r.bot_id, 'conv', r.conversation_id, 'root', r.root_id,
			'state', h.state, 'reason', h.reason, 'epoch', h.epoch, 'head', h.id, 'mine', r.epoch, 'notice', h.notice_state)
			FROM pa_requests r JOIN pa_requests h ON h.id = COALESCE(r.merged_into, r.id) ORDER BY r.created_at`)
	}
	open := func() string {
		return d.read("gian-v2.db", `SELECT json_object('id', r.id, 'message', r.message_id, 'bot', r.bot_id, 'state', r.state, 'reason', r.reason, 'epoch', r.epoch,
				'started', r.s2_started, 'attempts', r.attempts, 'handovers', r.handovers, 'next', r.next_attempt_at, 'notice', r.notice_state, 'updated', r.updated_at,
				'delivery', d.id, 'delivery_state', d.state, 'turn', t.id, 'turn_state', t.status, 'queue', q.id, 'hold', h.reason)
			FROM pa_requests r LEFT JOIN tool_deliveries d ON d.id = r.s2_delivery_id LEFT JOIN turns t ON t.id = COALESCE(r.s2_turn_id, d.turn_id)
			LEFT JOIN queue_entries q ON q.id = d.queue_id LEFT JOIN queue_entry_holds h ON h.queue_id = q.id WHERE r.finished_at IS NULL OR r.notice_state = 'due'`)
	}
	defer func() {
		d.note("open: %s\nat %s\nturns: %s", open(), time.Now().UTC(), d.read("gian-v2.db", `SELECT id || ' ' || session_id || ' ' || turn_number || ' ' || status || ' ' || started_at FROM turns ORDER BY rowid DESC LIMIT 6`))
	}()
	d.eventually("all messages to be dealt with", func() bool { return open() == "" })
	time.Sleep(300 * time.Millisecond)
	got := strings.Split(d.got(), "\n")
	count := func(lines []string, word string) (n int) {
		for _, line := range lines {
			if strings.Contains(line, word) {
				n++
			}
		}
		return n
	}
	type request struct {
		ID, Message, Bot, Conv, Root, State, Reason, Head string
		Epoch, Mine                                       int
	}
	of := map[string][]request{}
	for _, line := range strings.Split(requests(), "\n") {
		var r request
		if json.Unmarshal([]byte(line), &r) == nil {
			of[r.Message] = append(of[r.Message], r)
		}
	}
	wrong := func(m *randomMessage, format string, args ...any) {
		d.Errorf("%s (%s): %s\n%+v\nwakes: %s\nevents: %s\ndeliveries: %s", m.word, m.id, fmt.Sprintf(format, args...), of[m.id],
			d.read("gian-v2.db", `SELECT json_object('bot', bot_id, 'state', state, 'attempts', attempts, 'delivery', delivery_id, 'posted', posted, 'created', created_at, 'updated', updated_at) FROM im_wakes WHERE message_id = ?`, m.id),
			d.read("gian-v2.db", `SELECT json_object('id', id, 'kind', kind, 'at', created_at, 'payload', payload_json) FROM pa_events WHERE payload_json LIKE '%' || ? || '%'`, m.word),
			d.read("gian-v2.db", `SELECT json_object('id', d.id, 'state', d.state, 'queue', d.queue_id, 'waiting', q.id IS NOT NULL, 'turn', t.id, 'turn_state', t.status, 'error', t.error_json, 'at', t.started_at)
				FROM tool_deliveries d LEFT JOIN queue_entries q ON q.id = d.queue_id LEFT JOIN turns t ON t.id = d.turn_id
				WHERE d.id IN (SELECT delivery_id FROM im_wakes WHERE message_id = ?1) OR d.queue_id IN (SELECT e.queue_id FROM tool_deliveries e JOIN im_wakes w ON w.delivery_id = e.id WHERE w.message_id = ?1)`, m.id))
	}
	for _, m := range d.sent {
		runs := 0
		for _, r := range of[m.id] {
			runs += max(r.Epoch, r.Mine)
		}
		n := count(got, m.word)
		if d.switching {
			if n > m.bots {
				wrong(m, "the agent got it %d times", n)
			}
			// Once the older way had a message, a kill at the wrong moment can lose it.
			failed := d.read("gian-v2.db", `SELECT COUNT(*) FROM im_wakes WHERE message_id = ? AND (state IN ('failed', 'missed') OR attempts > 0)`, m.id) != "0"
			for _, r := range of[m.id] {
				failed = failed || r.State == "failed" || r.State == "expired"
			}
			if n < m.bots && !m.deleted && !failed {
				wrong(m, "the agent got it %d times instead of %d", n, m.bots)
			}
			for _, b := range d.bots {
				if n := count(strings.Split(d.postsBy(b.bot, m.conv, ""), "\n"), m.word); n > 1 {
					wrong(m, "%d answers", n)
				}
			}
			continue
		}
		if len(of[m.id]) != m.bots {
			wrong(m, "%d requests instead of %d", len(of[m.id]), m.bots)
		}
		if n > runs {
			wrong(m, "the agent got it %d times in %d runs", n, runs)
		}
		for _, r := range of[m.id] {
			answers := count(strings.Split(d.postsBy(r.Bot, r.Conv, r.Root), "\n"), m.word)
			notices := d.read("im-v2.db", `SELECT COUNT(*) FROM messages WHERE client_msg_id = ?`, fmt.Sprintf("pa1:%s:notice:%s:%d", r.Head, r.Reason, r.Epoch))
			switch {
			case answers > max(r.Epoch, r.Mine):
				wrong(m, "%d answers", answers)
			case r.State == "done" && answers == 0 && !m.deleted:
				wrong(m, "done without an answer")
			case r.State == "failed" && notices != "1":
				wrong(m, "%s notices", notices)
			case r.State == "cancelled" && !m.deleted && !d.headDeleted(r.Head):
				wrong(m, "cancelled")
			}
		}
	}
	d.note("%d messages, the agent got:\n%s", len(d.sent), strings.Join(got, "\n"))
}

func (d *day) headDeleted(id string) bool {
	message := d.read("gian-v2.db", `SELECT message_id FROM pa_requests WHERE id = ?`, id)
	for _, m := range d.sent {
		if m.id == message {
			return m.deleted
		}
	}
	return false
}

// postsBy is what an assistant wrote to a place, one line each.
func (d *day) postsBy(bot, conv, root string) string {
	return d.read("im-v2.db", `SELECT replace(json_extract(data, '$.body'), char(10), ' ') FROM messages
		WHERE conv = ?1 AND sender = 'bot_' || ?2 AND client_msg_id NOT LIKE 'pa1:%' AND (?3 = '' AND ?4 OR COALESCE(root_id, '') = ?3)`, conv, bot, root, d.switching)
}
