package sqlite_test

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestRoutingProfilesCRUD(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()
	repo := db.RoutingProfiles()
	if _, err := db.Agents().Create(ctx, storage.Agent{ID: "a", Name: "Agent", PluginID: "codex", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	p, err := repo.Get(ctx, "a")
	if err != nil || !reflect.DeepEqual(p, storage.DefaultRoutingProfile("a")) {
		t.Fatalf("default=%+v %v", p, err)
	}
	p.PlanLabel = "Ultra 20x"
	p.PoolWeight = 4
	p.PacingMode = "weekly_only"
	p.Specialties = []string{" GO ", "go"}
	p.AllowedDifficulties = []string{"simple"}
	p.MaxEffort = "high"
	p.PADelegationEnabled = false
	p.ExclusionReason = "Corporate account"
	p.LowWaterRatio = .2
	stored, err := repo.Put(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if stored.UpdatedAt == "" || stored.Specialties[0] != "go" || stored.PADelegationEnabled || stored.PoolWeight != 4 {
		t.Fatal(stored)
	}
	if _, err := time.Parse("2006-01-02 15:04:05", stored.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	got, err := repo.Get(ctx, "a")
	if err != nil || !reflect.DeepEqual(got, stored) {
		t.Fatalf("read=%+v %v", got, err)
	}
	list, err := repo.List(ctx)
	if err != nil || len(list) != 1 || !reflect.DeepEqual(list[0], got) {
		t.Fatalf("%+v %v", list, err)
	}
	stored.PoolWeight = 1
	stored.PADelegationEnabled = true
	if _, err := repo.Put(ctx, stored); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.Reader().QueryRow(`SELECT count(*) FROM agent_routing_profiles`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("upsert count=%d %v", count, err)
	}
	for range 2 {
		if err := repo.Delete(ctx, "a"); err != nil {
			t.Fatal(err)
		}
	}
	got, err = repo.Get(ctx, "a")
	if err != nil || !reflect.DeepEqual(got, storage.DefaultRoutingProfile("a")) {
		t.Fatalf("reset=%+v %v", got, err)
	}
	for _, op := range []func() error{
		func() error { _, err := repo.Get(ctx, "missing"); return err },
		func() error { _, err := repo.Put(ctx, storage.DefaultRoutingProfile("missing")); return err },
		func() error { return repo.Delete(ctx, "missing") },
	} {
		if err := op(); !errors.Is(err, storage.ErrNotFound) {
			t.Fatalf("missing agent: %v", err)
		}
	}
	if _, err := repo.Put(ctx, stored); err != nil {
		t.Fatal(err)
	}
	if err := db.Agents().Delete(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := db.Reader().QueryRow(`SELECT count(*) FROM agent_routing_profiles`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("cascade count=%d %v", count, err)
	}
}

func TestRoutingProfilesUpgradeExistingDatabase(t *testing.T) {
	ctx := context.Background()
	opts := sqlite.Options{Path: filepath.Join(t.TempDir(), "upgrade.db")}
	db, err := sqlite.Open(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{ID: "legacy", Name: "Existing", PluginID: "claude", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `DROP TABLE agent_routing_profiles; DELETE FROM host_schema_migrations WHERE filename='0018_agent_routing_profiles.sql'`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, err = sqlite.Open(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		p, err := db.RoutingProfiles().Get(ctx, "legacy")
		if err != nil || !reflect.DeepEqual(p, storage.DefaultRoutingProfile("legacy")) {
			t.Fatalf("upgraded=%+v %v", p, err)
		}
		var rows int
		if err := db.Reader().QueryRow(`SELECT count(*) FROM agent_routing_profiles`).Scan(&rows); err != nil || rows != 0 {
			t.Fatalf("upgrade inserted overrides: %d %v", rows, err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
