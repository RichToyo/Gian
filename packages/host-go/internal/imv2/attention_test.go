package imv2

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// attentionFixture is a Host that tells its owner about messages. Its loop isn't started: live hands
// it what happened since the last time, as if it came in now.
type attentionFixture struct {
	*searchFixture
	bus      *bus.Bus
	prefs    storage.NotificationPreferences
	mirrored map[string]time.Time
	now      time.Time
	after    int64
	notes    []ws.MessageAttentionMessage
	gone     []ws.AttentionControlItem
}

func newAttentionFixture(t *testing.T, dir string, told bool) *attentionFixture {
	t.Helper()
	f := &attentionFixture{bus: bus.New(), prefs: storage.DefaultNotificationPreferences(), mirrored: map[string]time.Time{}}
	opt := Options{DataDir: dir, LocalHostID: "search-host", Bus: f.bus}
	if told {
		opt.Attention = &AttentionOptions{
			Preferences: func(context.Context) storage.NotificationPreferences { return f.prefs },
			Mirrored:    func(_ context.Context, conv string) (time.Time, bool) { at, yes := f.mirrored[conv]; return at, yes },
			Notify:      func(n ws.MessageAttentionMessage) { f.notes = append(f.notes, n) },
			Withdraw:    func(items []ws.AttentionControlItem) { f.gone = append(f.gone, items...) },
			Now: func() time.Time {
				if f.now.IsZero() {
					return time.Now()
				}
				return f.now
			},
		}
	}
	rt, err := NewRuntime(context.Background(), opt)
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close(context.Background()) })
	for _, name := range []string{"Ada", "Bo"} {
		id := strings.ToLower(name)
		rt.RegisterLocalBot(LocalBot{ID: id, MemberID: "bot_" + id, Handle: id, DisplayName: name})
	}
	f.searchFixture = &searchFixture{t: t, ctx: context.Background(), dir: dir, rt: rt, mux: http.NewServeMux()}
	rt.RegisterRoutesWithOptions(f.mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	snap := rt.snapshot()
	if f.after, err = snap.client.LatestSeq(f.ctx, snap.companyID); err != nil {
		t.Fatal(err)
	}
	return f
}

// live gives back what the owner is told now, as "title: body".
func (f *attentionFixture) live() []string {
	f.t.Helper()
	first := f.after
	f.notes = nil
	snap := f.rt.snapshot()
	for {
		events, err := snap.client.ListEvents(f.ctx, snap.companyID, f.after, 200)
		if err != nil {
			f.t.Fatal(err)
		}
		for _, ev := range events {
			f.after = ev.Seq
			_ = f.rt.handleEvent(f.ctx, ev, false)
		}
		if len(events) < 200 {
			break
		}
	}
	told := []string{}
	for _, n := range f.notes {
		told = append(told, n.Title+": "+n.Body)
	}
	if first == f.after {
		return []string{}
	}
	return told
}

func (f *attentionFixture) send(conv, bot, root, id, body string, at time.Time) contract.Message {
	f.t.Helper()
	actor := f.rt.LocalOwner()
	if bot != "" {
		actor = contract.Actor{Kind: contract.Bot, ID: "bot_" + bot, HostID: f.rt.snapshot().localHostID}
	}
	cmd := contract.SendMessageCmd{ClientMsgID: id, Actor: actor, ConversationID: conv, RootID: root, Body: body}
	if strings.HasPrefix(id, "slk-") && strings.Contains(body, "@Owner") { // the bridge says whom it means
		cmd.Mentions = []contract.Actor{f.rt.LocalOwner()}
	}
	msg, err := f.rt.SendLocalMessageAt(f.ctx, cmd, at)
	if err != nil {
		f.t.Fatalf("send %q: %v", body, err)
	}
	return msg
}

// number is what the IM adds to the Dock.
func (f *attentionFixture) number() int {
	f.t.Helper()
	sum := 0
	for _, c := range f.rt.UnreadForOwner(f.ctx) {
		sum += c.Count()
	}
	return sum
}

func (f *attentionFixture) read(conv, root string, seq int64) {
	f.t.Helper()
	var thread *string
	if root != "" {
		thread = &root
	}
	if _, err := f.rt.NewPABridge().AckRead(f.ctx, conv, "1", thread, int(seq)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *attentionFixture) want(what string, told []string, number int) {
	f.t.Helper()
	if got := f.live(); !slices.Equal(got, told) {
		f.t.Errorf("%s: told %q, want %q", what, got, told)
	}
	if got := f.number(); got != number {
		f.t.Errorf("%s: the number is %d, want %d", what, got, number)
	}
}

func TestWhichMessagesReachTheOwner(t *testing.T) {
	f := newAttentionFixture(t, t.TempDir(), true)
	dm, build := f.dm("ada"), f.channel("build", "ada", "bo")
	f.live()
	none := []string{}

	f.say(dm, "", "", "Hello Ada", time.Time{})
	f.want("the owner's own message", none, 0)
	hello := f.say(dm, "ada", "", "Hello, I am **here**", time.Time{})
	f.want("a direct message", []string{"Ada: Hello, I am here"}, 1)
	f.say(dm, "ada", hello.ID, "And in the thread", time.Time{})
	f.want("a direct message in a thread", []string{"Ada: And in the thread"}, 2)
	f.send(dm, "ada", "", "pa1:job:ack", "On it", time.Time{})
	f.want("a receipt", none, 2)

	bots := f.say(build, "bo", "", "The build is green", time.Time{})
	f.want("a plain message in a channel", none, 2)
	f.say(build, "ada", bots.ID, "Good", time.Time{})
	f.want("a reply in a thread of others", none, 2)
	f.say(build, "bo", "", "@Owner have a look", time.Time{})
	f.want("a mention", []string{"Bo mentioned you in #build: @Owner have a look"}, 3)
	mine := f.say(build, "", "", "Who takes the release?", time.Time{})
	f.say(build, "ada", mine.ID, "I do", time.Time{})
	f.want("a reply in the owner's thread", []string{"Ada replied in #build: I do"}, 4)
	f.say(build, "", bots.ID, "Thank you both", time.Time{})
	f.want("the owner writes in a thread of others", none, 4)
	f.say(build, "bo", bots.ID, "Any time", time.Time{})
	f.want("which makes it theirs, too", []string{"Bo replied in #build: Any time"}, 5)

	follow := func(on bool) {
		if rec := f.request(http.MethodPost, "/api/im/conversations/"+build+"/threads/"+bots.ID+"/follow", fmt.Sprintf(`{"following":%v}`, on)); rec.Code != http.StatusOK {
			t.Fatal(rec.Code, rec.Body)
		}
	}
	follow(false)
	f.say(build, "ada", bots.ID, "Still there?", time.Time{})
	if told := f.live(); len(told) != 0 {
		t.Errorf("a thread that isn't followed any more: %q", told)
	}
	follow(true)
	f.say(build, "ada", bots.ID, "And now?", time.Time{})
	if told := f.live(); !slices.Equal(told, []string{"Ada replied in #build: And now?"}) {
		t.Errorf("a followed thread: %q", told)
	}
	if got := f.notes[0].Conversation; got != "Thread in #build" {
		t.Errorf("several of them are joined as %q", got)
	}

	f.prefs.ChannelMessages = true
	f.say(build, "", "", "All of you", time.Time{})
	f.say(build, "bo", "", "Yes?", time.Time{})
	if told := f.live(); !slices.Equal(told, []string{"Bo in #build: Yes?"}) {
		t.Errorf("with every message on: %q", told)
	}
}

// What a bot writes in the channel itself, while it works on a message there, is an answer to its sender.
func TestABotsAnswerInAChannel(t *testing.T) {
	dir := t.TempDir()
	f := newAttentionFixture(t, dir, true)
	build := f.channel("build", "ada", "bo")
	f.live()
	works := func(on contract.Message, bot string, phase im.ReceiptPhase) {
		f.rt.updateReceipt(build, im.Receipt{MessageID: on.ID, BotMemberID: "bot_" + bot, Phase: &phase}, "", true)
	}
	asked := f.say(build, "", "", "@ada how long?", time.Time{})
	works(asked, "ada", im.PhaseWorking)
	f.say(build, "ada", "", "Ten minutes", time.Time{})
	f.say(build, "bo", "", "Good to know", time.Time{})
	f.want("an answer, and a word of another bot", []string{"Ada replied in #build: Ten minutes"}, 1)
	works(asked, "ada", im.PhaseDone)
	f.say(build, "ada", "", "By the way", time.Time{})
	f.want("after the turn", []string{}, 1)

	others := f.say(build, "bo", "", "@ada and for me?", time.Time{})
	works(others, "ada", im.PhaseWorking)
	f.say(build, "ada", "", "Five", time.Time{})
	f.want("an answer to another bot", []string{}, 1)

	again := newAttentionFixture(t, dir, true)
	if got := again.number(); got != 1 {
		t.Errorf("after a restart the number is %d, want 1", got)
	}
}

func TestNeverTwiceForOneMessage(t *testing.T) {
	f := newAttentionFixture(t, t.TempDir(), true)
	dm := f.dm("ada")
	f.live()
	before := f.after
	msg := f.say(dm, "ada", "", "Once", time.Time{})
	f.want("the first time", []string{"Ada: Once"}, 1)
	f.after = before // the same events once more, as after a line that broke
	f.want("once more", []string{}, 1)
	if err := f.rt.snapshot().client.EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: msg.Sender, ConversationID: dm, MessageID: msg.ID, Body: "Once, edited"}); err != nil {
		t.Fatal(err)
	}
	f.want("an edit", []string{}, 1)

	build := f.channel("build", "ada")
	plain := f.say(build, "ada", "", "Look at this", time.Time{})
	f.want("a plain one", []string{}, 1)
	if err := f.rt.snapshot().client.EditMessage(f.ctx, contract.EditMessageCmd{OpID: uuid.NewString(), Actor: plain.Sender, ConversationID: build, MessageID: plain.ID, Body: "@Owner look at this"}); err != nil {
		t.Fatal(err)
	}
	f.want("an edit that adds a mention counts, and isn't told", []string{}, 2)
}

func TestOldMessagesMakeNoBurst(t *testing.T) {
	const many = 1000
	dir := t.TempDir()
	old := newAttentionFixture(t, dir, false) // a version that knew nothing of this
	dm, news := old.dm("ada"), old.channel("news", "ada")
	for i := range many {
		old.send(dm, "ada", "", uuid.NewString(), fmt.Sprintf("From before %d", i), time.Time{})
	}
	if err := old.rt.Close(old.ctx); err != nil {
		t.Fatal(err)
	}

	f := newAttentionFixture(t, dir, true)
	f.want("a first start on a thousand unread messages", []string{}, 0)

	hourAgo := time.Now().Add(-time.Hour)
	slackTS := func(at time.Time, i int) string { return fmt.Sprintf("%d.%06d", at.Unix(), i+1) }
	for i := range many {
		f.send(dm, "ada", "", fmt.Sprintf("v1:%d", i), "Imported", hourAgo)
		f.send(news, "ada", "", "slk-history-C1-"+slackTS(hourAgo, i), "@Owner from the channel's history", hourAgo)
	}
	f.want("an import and a channel's history", []string{}, 0)

	f.mirrored[news] = hourAgo.Add(-time.Hour)
	f.send(news, "ada", "", "slk-history-C1-"+slackTS(hourAgo, many), "@Owner while the Mac was asleep", hourAgo)
	f.want("what Slack kept while the Mac was asleep counts, but is not told", []string{}, 1)
	f.send(news, "ada", "", "slk-C1-"+slackTS(hourAgo, many+1), "@Owner late", time.Now())
	f.want("one that comes an hour late in a live channel", []string{}, 2)
	f.send(dm, "ada", "", uuid.NewString(), "Late", time.Now().Add(-notifyWithin-time.Second))
	f.want("a message written more than five minutes ago", []string{}, 3)

	for range many {
		f.send(dm, "ada", "", uuid.NewString(), "New", time.Time{})
	}
	start := time.Now()
	if told := f.live(); len(told) != many {
		t.Errorf("told of %d of %d new ones", len(told), many)
	}
	if got := f.number(); got != many+3 {
		t.Errorf("the number is %d, want %d", got, many+3)
	}
	if took := time.Since(start); took > 20*time.Second {
		t.Errorf("a thousand messages took %v", took)
	}
}

func TestReadingLowersTheNumberAndTakesTheNotificationAway(t *testing.T) {
	dir := t.TempDir()
	f := newAttentionFixture(t, dir, true)
	dm, build := f.dm("ada"), f.channel("build", "ada")
	f.live()
	first := f.say(dm, "ada", "", "One", time.Time{})
	f.say(dm, "ada", "", "Two", time.Time{})
	mine := f.say(build, "", "", "Mine", time.Time{})
	reply := f.say(build, "ada", mine.ID, "In your thread", time.Time{})
	mention := f.say(build, "ada", "", "@Owner in the channel", time.Time{})
	f.live()
	step := func(what string, number int, gone ...ws.AttentionControlItem) {
		t.Helper()
		if got := f.number(); got != number {
			t.Errorf("%s: the number is %d, want %d", what, got, number)
		}
		if !slices.Equal(f.gone, gone) {
			t.Errorf("%s: taken away %+v, want %+v", what, f.gone, gone)
		}
		f.gone = nil
	}
	step("nothing read", 4)
	f.read(dm, "", first.Seq)
	step("one of two read", 3, ws.AttentionControlItem{ID: "im:" + dm, Generation: int(first.Seq), Read: true})
	f.read(build, "", mention.Seq)
	step("a channel read, not its thread", 2, ws.AttentionControlItem{ID: "im:" + build, Generation: int(mention.Seq), Read: true})

	again := newAttentionFixture(t, dir, true) // as another start sees it
	if got := again.number(); got != 2 {
		t.Errorf("after a restart the number is %d, want 2", got)
	}
	f.read(build, mine.ID, reply.Seq)
	step("the thread read", 1, ws.AttentionControlItem{ID: "im:" + build + "/" + mine.ID, Generation: int(reply.Seq), Read: true})

	// What a desktop asks after it was away.
	items := f.rt.AttentionLookup(f.ctx, []ws.AttentionInboxRef{{ID: "im:" + build + "/" + mine.ID, Generation: int(reply.Seq)}, {ID: "im:" + dm, Generation: int(first.Seq)}, {ID: "im:" + dm, Generation: int(first.Seq) + 1}, {ID: "im:nowhere", Generation: 1}})
	got := []string{}
	for _, item := range items {
		got = append(got, fmt.Sprint(item.Read, item.Terminal))
	}
	if !slices.Equal(got, []string{"true false", "true false", "false false", "true true"}) {
		t.Errorf("lookup: %v", got)
	}
}

func TestDeletingAMessageOrAConversation(t *testing.T) {
	f := newAttentionFixture(t, t.TempDir(), true)
	dm, build := f.dm("ada"), f.channel("build", "ada")
	f.live()
	msg := f.say(dm, "ada", "", "Never mind", time.Time{})
	f.say(build, "ada", "", "@Owner look", time.Time{})
	f.live()
	if got := f.number(); got != 2 {
		t.Fatalf("the number is %d, want 2", got)
	}
	if err := f.rt.snapshot().client.DeleteMessage(f.ctx, contract.DeleteMessageCmd{OpID: uuid.NewString(), Actor: msg.Sender, ConversationID: dm, MessageID: msg.ID}); err != nil {
		t.Fatal(err)
	}
	f.want("a deleted message", []string{}, 1)
	if items := f.rt.AttentionLookup(f.ctx, []ws.AttentionInboxRef{{ID: "im:" + dm, Generation: int(msg.Seq)}}); len(items) != 1 || !items[0].Terminal || items[0].Read {
		t.Errorf("a desktop that asks later: %+v", items)
	}
	if want := (ws.AttentionControlItem{ID: "im:" + dm, Generation: int(msg.Seq), Terminal: true}); !slices.Contains(f.gone, want) {
		t.Errorf("its notification stays: %+v", f.gone)
	}
	f.gone = nil
	if rec := f.request(http.MethodDelete, "/api/im/conversations/"+build, ""); rec.Code >= 300 {
		t.Fatal(rec.Code, rec.Body)
	}
	f.want("a deleted channel", []string{}, 0)
	if len(f.gone) != 1 || f.gone[0].ID != "im:"+build || !f.gone[0].Read || !f.gone[0].Terminal {
		t.Errorf("its notifications stay: %+v", f.gone)
	}
}

func TestNotificationLevels(t *testing.T) {
	dir := t.TempDir()
	f := newAttentionFixture(t, dir, true)
	dm, build, news := f.dm("ada"), f.channel("build", "ada"), f.channel("news", "ada")
	f.mirrored[news] = time.Now().Add(-time.Hour)
	f.live()
	level := func(conv, to string) {
		t.Helper()
		if err := f.rt.SetNotificationLevel(f.ctx, conv, to); err != nil {
			t.Fatal(err)
		}
	}
	// One message of each kind; the answer says which were told.
	kinds := func() (told string) {
		t.Helper()
		f.say(dm, "ada", "", "@Owner direct", time.Time{})
		f.say(build, "ada", "", "@Owner mention", time.Time{})
		f.say(build, "ada", "", "plain", time.Time{})
		f.say(news, "ada", "", "@Owner slack", time.Time{})
		for _, line := range f.live() {
			told += line[strings.LastIndex(line, " ")+1:] + " "
		}
		return strings.TrimSpace(told)
	}
	on := storage.DefaultNotificationPreferences()
	for _, c := range []struct {
		name string
		set  func(*storage.NotificationPreferences)
		want string
	}{
		{"as it comes", func(*storage.NotificationPreferences) {}, "direct mention slack"},
		{"direct messages off", func(p *storage.NotificationPreferences) { p.DirectMessages = false }, "mention slack"},
		{"mentions off", func(p *storage.NotificationPreferences) { p.Mentions = false }, "direct"},
		{"other messages on", func(p *storage.NotificationPreferences) { p.ChannelMessages = true }, "direct mention plain slack"},
		{"channels from Slack off", func(p *storage.NotificationPreferences) { p.SlackChannels = false }, "direct mention"},
		{"the main switch off", func(p *storage.NotificationPreferences) { p.Enabled, p.ChannelMessages = false, true }, ""},
	} {
		f.prefs = on
		c.set(&f.prefs)
		if got := kinds(); got != c.want {
			t.Errorf("%s: told %q, want %q", c.name, got, c.want)
		}
	}
	f.prefs = on
	if got := f.number(); got != 18 {
		t.Errorf("the settings decide what is told, not what counts: %d, want 18", got)
	}
	f.prefs.SlackChannels = false
	if got := f.number(); got != 12 {
		t.Errorf("without the channels from Slack: %d, want 12", got)
	}

	level(news, levelMentions)
	f.prefs.ChannelMessages = true
	f.say(news, "ada", "", "plain in a channel for mentions", time.Time{})
	if told := f.live(); len(told) != 0 {
		t.Errorf("at the level of mentions: %q", told)
	}
	f.prefs.ChannelMessages = false
	level(build, levelAll)
	level(dm, levelNone)
	if items := f.rt.AttentionLookup(f.ctx, []ws.AttentionInboxRef{{ID: "im:" + dm, Generation: 1 << 30}}); len(items) != 1 || !items[0].Read || !items[0].Terminal {
		t.Errorf("a desktop that asks about a muted conversation later: %+v", items)
	}
	if got := kinds(); got != "mention plain slack" {
		t.Errorf("a level of its own goes before the settings: %q", got)
	}
	if got := f.number(); got != 14 { // 7 mentions in each channel, nothing from the muted conversation
		t.Errorf("a muted conversation counts: %d, want 14", got)
	}
	if !slices.ContainsFunc(f.gone, func(i ws.AttentionControlItem) bool { return i.ID == "im:"+dm && i.Read && i.Terminal }) {
		t.Errorf("muting doesn't take its notifications away: %+v", f.gone)
	}
	f.prefs.Enabled = false
	if got := kinds(); got != "" {
		t.Errorf("the main switch goes before the levels: %q", got)
	}

	again := newAttentionFixture(t, dir, true)
	again.mirrored[news] = f.mirrored[news]
	if got := again.number(); got != 16 {
		t.Errorf("after a restart the levels are gone: %d, want 16", got)
	}
	events, stop := again.bus.Subscribe("im:changed", 16)
	defer stop()
	if err := again.rt.SetNotificationLevel(f.ctx, dm, ""); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-events:
		if changed, ok := ev.Payload.(im.WSChangedEvent); !ok || changed.ConversationID != dm {
			t.Errorf("the pages hear %+v", ev.Payload)
		}
	default:
		t.Error("no page hears of the new level")
	}
	f = newAttentionFixture(t, dir, true)
	f.mirrored[news] = again.mirrored[news]
	if got := kinds(); got != "direct mention plain slack" {
		t.Errorf("back to the settings, after one more restart: %q", got)
	}
	if err := f.rt.SetNotificationLevel(f.ctx, dm, "sometimes"); err == nil {
		t.Error("a level that doesn't exist is taken")
	}
	if err := f.rt.SetNotificationLevel(f.ctx, "nowhere", levelAll); err == nil {
		t.Error("a conversation that doesn't exist gets a level")
	}
}

func TestDirectoryShowsWhatCounts(t *testing.T) {
	f := newAttentionFixture(t, t.TempDir(), true)
	dm, build := f.dm("ada"), f.channel("build", "ada")
	f.live()
	mine := f.say(build, "", "", "Mine", time.Time{})
	f.say(build, "ada", mine.ID, "In your thread", time.Time{})
	f.say(build, "ada", "", "@Owner here", time.Time{})
	f.say(dm, "ada", "", "Hello", time.Time{})
	f.live()
	rows := func() map[string]string {
		items, err := f.rt.NewPABridge().ListDirectoryItems(f.ctx, 0)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for _, item := range items {
			out[item["channelId"].(string)] = fmt.Sprintf("%v %v %v %v", item["badge"], item["threadBadge"], item["notificationLevel"], item["notificationDefault"])
		}
		return out
	}
	got := rows()
	if got[build] != "2 1 <nil> mentions" || got[dm] != "1 0 <nil> all" {
		t.Errorf("rows: %v", got)
	}
	if err := f.rt.SetNotificationLevel(f.ctx, build, levelNone); err != nil {
		t.Fatal(err)
	}
	if got := rows()[build]; got != "0 0 none mentions" {
		t.Errorf("a muted row: %s", got)
	}
}

func TestNoteText(t *testing.T) {
	key := "sk-" + strings.Repeat("a1B2", 10)
	for body, want := range map[string]string{
		"Hello":                        "Hello",
		"## Done\n\n- **two** `files`": "Done two files",
		"See [the page](https://example.test/a) and <https://example.test/b>": "See the page and https://example.test/b",
		"| Run | Now |\n| --- | --- |\n| Small | 9 ms |":                      "Run | Now Small | 9 ms",
		"```go\nfmt.Println(1)\n```":                                          "fmt.Println(1)",
		"2 * 3 * 4 and snake_case_id":                                         "2 * 3 * 4 and snake_case_id",
		"a basic question":                                                    "a basic question",
		"":                                                                    "Sent a message",
	} {
		if got := noteText(contract.Message{Body: body}); got != want {
			t.Errorf("%q: %q, want %q", body, got, want)
		}
	}
	for _, body := range []string{"the key is " + key, "Authorization: Bearer " + key, "password=hunter2hunter2"} {
		if got := noteText(contract.Message{Body: body}); strings.Contains(got, key) || strings.Contains(got, "hunter2") {
			t.Errorf("a secret is shown: %q", got)
		}
	}
	long := noteText(contract.Message{Body: strings.Repeat("word ", 400)})
	if n := len([]rune(long)); n > noteTextUnits || !strings.HasSuffix(long, "…") {
		t.Errorf("a long message has %d letters: %q", n, long)
	}
	image := contract.AttachmentRef{ContentType: "image/png", Name: "a.png"}
	if got := noteText(contract.Message{Attachments: []contract.AttachmentRef{image, image}}); got != "Sent 2 images" {
		t.Errorf("images: %q", got)
	}
	if got := noteText(contract.Message{Attachments: []contract.AttachmentRef{image}}); got != "Sent an image" {
		t.Errorf("one image: %q", got)
	}
	if got := noteText(contract.Message{Attachments: []contract.AttachmentRef{{ContentType: "text/plain", Name: "a.txt"}, image}}); got != "Sent 2 files" {
		t.Errorf("files: %q", got)
	}
}
