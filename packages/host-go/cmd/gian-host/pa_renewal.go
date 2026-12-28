package main

import (
	"context"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

func (d *sessionManagerPADriver) RotateIdleBotSession(ctx context.Context, id string, commit func() error) error {
	if d.sessMgr == nil {
		return commit()
	}
	return d.sessMgr.RotateIdleBotSession(ctx, id, commit)
}

func (d *sessionManagerPADriver) RenewIdleBotSession(ctx context.Context, candidate session.PARenewal) error {
	if d.sessMgr == nil {
		return nil
	}
	return d.sessMgr.RenewIdleBotSession(ctx, candidate)
}
