package storage

import (
	"math"
	"slices"
	"strings"
	"testing"
)

func TestRoutingProfileValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*AgentRoutingProfile)
	}{
		{"zero weight", func(p *AgentRoutingProfile) { p.PoolWeight = 0 }},
		{"negative weight", func(p *AgentRoutingProfile) { p.PoolWeight = -1 }},
		{"large weight", func(p *AgentRoutingProfile) { p.PoolWeight = 100.1 }},
		{"NaN weight", func(p *AgentRoutingProfile) { p.PoolWeight = math.NaN() }},
		{"infinite weight", func(p *AgentRoutingProfile) { p.PoolWeight = math.Inf(1) }},
		{"negative low water", func(p *AgentRoutingProfile) { p.LowWaterRatio = -.01 }},
		{"large low water", func(p *AgentRoutingProfile) { p.LowWaterRatio = 1.01 }},
		{"NaN low water", func(p *AgentRoutingProfile) { p.LowWaterRatio = math.NaN() }},
		{"infinite low water", func(p *AgentRoutingProfile) { p.LowWaterRatio = math.Inf(1) }},
		{"unknown pacing", func(p *AgentRoutingProfile) { p.PacingMode = "daily" }},
		{"unknown effort", func(p *AgentRoutingProfile) { p.MaxEffort = "ultra" }},
		{"unknown difficulty", func(p *AgentRoutingProfile) { p.AllowedDifficulties = []string{"hard"} }},
		{"invalid tag", func(p *AgentRoutingProfile) { p.Specialties = []string{"bad tag"} }},
		{"too many tags", func(p *AgentRoutingProfile) { p.Specialties = make([]string, 33) }},
		{"long tag", func(p *AgentRoutingProfile) { p.Specialties = []string{strings.Repeat("x", 65)} }},
		{"control reason", func(p *AgentRoutingProfile) { p.ExclusionReason = "bad\nreason" }},
		{"large label", func(p *AgentRoutingProfile) { p.PlanLabel = strings.Repeat("x", 513) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := DefaultRoutingProfile("a")
			tc.edit(&p)
			if p.Validate() == nil {
				t.Fatal("accepted invalid profile")
			}
		})
	}
	for _, weight := range []float64{.001, 1, 4, 100} {
		for _, water := range []float64{0, .15, 1} {
			p := DefaultRoutingProfile("a")
			p.PoolWeight = weight
			p.LowWaterRatio = water
			if err := p.Validate(); err != nil {
				t.Fatal(err)
			}
		}
	}
	p := DefaultRoutingProfile("a")
	p.Specialties = []string{" Go ", "SQL", "go"}
	p.AllowedDifficulties = []string{"complex", "simple", "complex"}
	if err := p.Validate(); err != nil || !slices.Equal(p.Specialties, []string{"go", "sql"}) || !slices.Equal(p.AllowedDifficulties, []string{"complex", "simple"}) {
		t.Fatalf("%+v %v", p, err)
	}
}
