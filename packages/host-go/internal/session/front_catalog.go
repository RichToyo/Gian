package session

import (
	"context"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// ResolveCatalogOptionsForAgent resolves model-specific proxy ConfigOptions for
// an agent/executor using an already-running proxy client's catalog.resolve RPC.
// It returns (nil, false, nil) when no live proxy is running, when the provider
// does not use catalog.resolve (such as Codex), or when the live proxy does not
// advertise catalog.resolve.
func (m *Manager) ResolveCatalogOptionsForAgent(ctx context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error) {
	model = strings.TrimSpace(model)
	if m == nil || model == "" {
		return nil, false, nil
	}
	if proxy.CanonicalProviderID(executor) == "codex" {
		return nil, false, nil
	}
	client := m.lookupLiveClientForAgent(ctx, agentID, executor)
	if client == nil || !client.HasCapability(proxy.CapCatalogResolve) {
		return nil, false, nil
	}
	cat, err := client.CatalogList(ctx)
	if err != nil || cat.CatalogRevision == "" {
		return nil, false, err
	}
	modelKey := "model"
	for _, opt := range cat.ConfigOptions {
		if opt.Role == "model" && opt.ID != "" {
			modelKey = opt.ID
			break
		}
		if opt.ID == "model" {
			modelKey = opt.ID
		}
	}
	res, err := client.CatalogResolve(ctx, proxy.CatalogResolveParams{
		CatalogRevision: cat.CatalogRevision,
		TurnConfig:      proxy.ConfigMap{modelKey: model},
	})
	if err != nil {
		return nil, false, err
	}
	return res.ConfigOptions, true, nil
}
