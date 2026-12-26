package session

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestApprovalCreationAtomicity(t *testing.T) {
	const deferredFailure = `
        CREATE TABLE bad_commit (id TEXT REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fault AFTER INSERT ON proxy_interactions BEGIN
            INSERT INTO bad_commit VALUES ('missing-session');
        END`
	for _, tc := range []struct {
		name, fault string
		route       bool
	}{
		{"interaction", `CREATE TRIGGER fault BEFORE INSERT ON proxy_interactions BEGIN SELECT RAISE(ABORT, 'interaction'); END`, false},
		{"inbox", `CREATE TRIGGER fault BEFORE INSERT ON inbox_items BEGIN SELECT RAISE(ABORT, 'inbox'); END`, false},
		{"meta", `CREATE TRIGGER fault BEFORE UPDATE ON inbox_meta BEGIN SELECT RAISE(ABORT, 'meta'); END`, false},
		{"session", `CREATE TRIGGER fault BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'session'); END`, false},
		{"ignored", `CREATE TRIGGER fault BEFORE INSERT ON inbox_items BEGIN SELECT RAISE(IGNORE); END`, false},
		{"commit", deferredFailure, false},
		{"routed_commit", deferredFailure, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/atomic.db"})
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			events := bus.New()
			defer events.Close()
			m, err := NewManager(ctx, ManagerOptions{DB: db, Bus: events, InteractionTimeout: time.Hour})
			if err != nil {
				t.Fatal(err)
			}
			defer m.Close(ctx)
			sess, err := m.CreateSession(ctx, CreateSessionInput{Executor: "codex", SessionType: "coding"})
			if err != nil {
				t.Fatal(err)
			}
			attention, cancel := events.Subscribe("attention", 8)
			defer cancel()
			created, cancelCreated := events.Subscribe("approval:created", 8)
			defer cancelCreated()
			router := &stubInteractionRouter{shouldRoute: tc.route, routeResult: true, receivedCh: make(chan WorkerInteractionEvent, 8)}
			m.SetInteractionRouter(router)
			reg := NewInteractionKindRegistry()
			const id = "atomic"
			request := func(wantInsert, wantErr bool) {
				t.Helper()
				inserted, err := m.handleInteractionRequested(ctx, sess, &proxy.Notification{}, proxy.InteractionRequestedData{
					InteractionID: id, Title: "Confirm", Presentation: proxy.InteractionPresentation{Kind: "approval"},
				}, reg)
				m.bgWG.Wait()
				if inserted != wantInsert || (err != nil) != wantErr {
					t.Errorf("inserted=%v err=%v, want inserted=%v error=%v", inserted, err, wantInsert, wantErr)
				}
			}
			exec := func(sql string) {
				t.Helper()
				if _, err := db.Writer().Exec(sql); err != nil {
					t.Fatal(err)
				}
			}
			type state struct {
				pending, inbox, meta, revision int
				status                         string
			}
			read := func() (s state) {
				t.Helper()
				if err := db.Reader().QueryRow(`
                    SELECT (SELECT count(*) FROM proxy_interactions),
                           (SELECT count(*) FROM inbox_items),
                           (SELECT revision FROM inbox_meta WHERE singleton=1),
                           revision, status FROM sessions WHERE id=?`, sess.ID).
					Scan(&s.pending, &s.inbox, &s.meta, &s.revision, &s.status); err != nil {
					t.Fatal(err)
				}
				return
			}
			before := read()
			exec(tc.fault)
			request(false, true)
			if got := read(); got != before {
				t.Errorf("partial commit: before=%+v after=%+v", before, got)
			}
			if _, registered := reg.Lookup(id); registered || len(attention)+len(created)+len(router.receivedCh)+len(m.timers) != 0 {
				t.Errorf("effects after failure: registered=%v attention=%d created=%d routed=%d timers=%d", registered, len(attention), len(created), len(router.receivedCh), len(m.timers))
			}

			exec("DROP TRIGGER fault")
			request(true, false)
			request(false, false)
			if inter, err := m.GetInteraction(ctx, id); err != nil || inter.Status != "pending" || inter.Revision != 1 {
				t.Fatalf("pending replay: %+v, %v", inter, err)
			}
			want := before
			want.pending, want.status = 1, "pending"
			want.revision++
			if !tc.route {
				want.inbox++
				want.meta++
			}
			if got := read(); got != want {
				t.Errorf("after replay: %+v, want %+v", got, want)
			}
			if len(created) != 1 || len(m.timers) != 1 || len(attention)+len(router.receivedCh) != 1 {
				t.Error("expected one publication, timer and handoff")
			}
			exec(`UPDATE proxy_interactions SET status='resolved', revision=2`)
			reg.Delete(id)
			request(false, false)
			inter, err := m.GetInteraction(ctx, id)
			if err != nil || inter.Status != "resolved" || inter.Revision != 2 {
				t.Fatalf("resolved replay: %+v, %v", inter, err)
			}
			if _, ok := reg.Lookup(id); ok || read() != want || len(created) != 1 || len(attention)+len(router.receivedCh) != 1 {
				t.Error("replay republished a resolved request")
			}
		})
	}
}
