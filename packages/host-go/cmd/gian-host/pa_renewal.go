package main

import "context"

func (d *sessionManagerPADriver) RotateIdleBotSession(ctx context.Context, id string, commit func() error) error {
	if d.sessMgr == nil {
		return commit()
	}
	return d.sessMgr.RotateIdleBotSession(ctx, id, commit)
}
