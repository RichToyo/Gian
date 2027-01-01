package main

import (
	"context"
	"log/slog"
	"time"
)

func (r *m4m5Runtime) startLifecycleMaintenance(ctx context.Context) {
	r.bgWG.Add(1)
	go func() {
		defer r.bgWG.Done()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := r.Connector.ExpireBindings(ctx); err != nil && ctx.Err() == nil {
					slog.Warn("Connector lifecycle maintenance failed", "error", err)
				}
				if err := r.PA.ReportStalledWorkers(ctx); err != nil && ctx.Err() == nil {
					slog.Warn("Worker lifecycle observation failed", "error", err)
				}
			}
		}
	}()
}
