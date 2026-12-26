package main

import (
	"context"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

func (d *sessionManagerPADriver) RenewIdleBotSession(ctx context.Context, candidate session.PARenewal) error {
	if d.sessMgr == nil {
		return nil
	}
	return d.sessMgr.RenewIdleBotSession(ctx, candidate)
}
