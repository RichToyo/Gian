package imv2

import (
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest/requesttest"
)

// EitherWay lets the messages of a runtime take the way with the request store if the tests are to
// run on it. The WakeFunc is the same for both.
func EitherWay(t testing.TB, opts Options, bots ...string) Options {
	if requesttest.On() {
		db := requesttest.Open(t, bots...)
		opts.WakeFunc = requesttest.Agent(t, db, opts.WakeFunc)
		opts.Requests = &RequestOptions{DB: db}
	}
	return opts
}
