package storage

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// AgentRoutingProfile is a global override. A missing row has the defaults below.
type AgentRoutingProfile struct {
	AgentID             string   `json:"agentId"`
	PlanLabel           string   `json:"planLabel"`
	PoolWeight          float64  `json:"poolWeight"`
	PacingMode          string   `json:"pacingMode"`
	Specialties         []string `json:"specialties"`
	AllowedDifficulties []string `json:"allowedDifficulties"`
	MaxEffort           string   `json:"maxEffort"`
	PADelegationEnabled bool     `json:"paDelegationEnabled"`
	ExclusionReason     string   `json:"exclusionReason"`
	LowWaterRatio       float64  `json:"lowWaterRatio"`
	UpdatedAt           string   `json:"updatedAt"`
}

type RoutingProfileRepo interface {
	Get(context.Context, string) (AgentRoutingProfile, error)
	List(context.Context) ([]AgentRoutingProfile, error)
	Put(context.Context, AgentRoutingProfile) (AgentRoutingProfile, error)
	Delete(context.Context, string) error
}

func DefaultRoutingProfile(agentID string) AgentRoutingProfile {
	return AgentRoutingProfile{AgentID: agentID, PoolWeight: 1, PacingMode: "auto", Specialties: []string{}, AllowedDifficulties: []string{}, PADelegationEnabled: true, LowWaterRatio: .15}
}

var routingTagPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// NormalizeRoutingTags returns a stable set of lowercase, trimmed ASCII tags.
func NormalizeRoutingTags(tags []string) ([]string, error) {
	if len(tags) > 32 {
		return nil, fmt.Errorf("%w: at most 32 tags are allowed", ErrInvalid)
	}
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		tag = strings.ToLower(strings.TrimSpace(tag))
		if !routingTagPattern.MatchString(tag) {
			return nil, fmt.Errorf("%w: tags must match [a-z0-9][a-z0-9_-]{0,63}", ErrInvalid)
		}
		out = append(out, tag)
	}
	slices.Sort(out)
	return slices.Compact(out), nil
}

func (p *AgentRoutingProfile) Validate() error {
	invalid := func(s string) error { return fmt.Errorf("%w: %s", ErrInvalid, s) }
	if strings.TrimSpace(p.AgentID) == "" {
		return invalid("agentId is required")
	}
	if math.IsNaN(p.PoolWeight) || math.IsInf(p.PoolWeight, 0) || p.PoolWeight <= 0 || p.PoolWeight > 100 {
		return invalid("poolWeight must be finite and in (0, 100]")
	}
	if math.IsNaN(p.LowWaterRatio) || math.IsInf(p.LowWaterRatio, 0) || p.LowWaterRatio < 0 || p.LowWaterRatio > 1 {
		return invalid("lowWaterRatio must be finite and in [0, 1]")
	}
	if !slices.Contains([]string{"auto", "rolling_and_weekly", "weekly_only", "monthly_and_short"}, p.PacingMode) {
		return invalid("invalid pacingMode")
	}
	if !slices.Contains([]string{"", "low", "medium", "high", "xhigh"}, p.MaxEffort) {
		return invalid("invalid maxEffort")
	}
	for _, value := range []string{p.PlanLabel, p.ExclusionReason} {
		if len(value) > 512 || !utf8.ValidString(value) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
			return invalid("labels and reasons must be at most 512 bytes without control characters")
		}
	}
	tags, err := NormalizeRoutingTags(p.Specialties)
	if err != nil {
		return err
	}
	p.Specialties = tags
	if len(p.AllowedDifficulties) > 3 {
		return invalid("allowedDifficulties must be a subset of simple, standard, complex")
	}
	for _, d := range p.AllowedDifficulties {
		if !slices.Contains([]string{"simple", "standard", "complex"}, d) {
			return invalid("invalid allowedDifficulties")
		}
	}
	p.AllowedDifficulties = append([]string{}, p.AllowedDifficulties...)
	slices.Sort(p.AllowedDifficulties)
	p.AllowedDifficulties = slices.Compact(p.AllowedDifficulties)
	return nil
}
