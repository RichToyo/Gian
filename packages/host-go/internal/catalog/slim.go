package catalog

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"time"
)

type slimCatalog struct {
	SchemaVersion int          `json:"schemaVersion"`
	SourceID      string       `json:"sourceId"`
	Sequence      int          `json:"sequence"`
	PublishedAt   string       `json:"publishedAt"`
	Plugins       []slimPlugin `json:"plugins"`
}

type slimPlatform struct {
	ProxyAsset DownloadAsset `json:"proxyAsset"`
}

type slimPlugin struct {
	ID                 string                      `json:"id"`
	DisplayName        string                      `json:"displayName"`
	Tagline            string                      `json:"tagline,omitempty"`
	HomepageURL        string                      `json:"homepageUrl,omitempty"`
	ProxyVersion       string                      `json:"proxyVersion"`
	ProtocolRange      string                      `json:"protocolRange"`
	ProcessScope       string                      `json:"processScope"`
	Manifest           *DownloadAsset              `json:"manifest"`
	Platforms          map[PlatformID]slimPlatform `json:"platforms"`
	RuntimeRequirement *RuntimeRequirement         `json:"runtimeRequirement"`
	Runtime            *ManagedRuntimeDistribution `json:"runtime"`
	GenerationID       string                      `json:"generationId"`
	Certificate        ManagedRuntimeCertificate   `json:"certificate"`
	Companions         []RuntimeCompanion          `json:"companions,omitempty"`
}

// Both fresh downloads and disk reloads must pass the same signature and
// coordinate checks before conversion to the installer's stable channel.
func (v *Verifier) verifyGeneration(files map[string][]byte, watermark int) (*CatalogIndexV1, error) {
	if files[SlimIndex] == nil && files[SlimSignature] == nil {
		content := make(map[string][]byte)
		for k, b := range files {
			if k != CatalogSignatureAssetName && k != OfficialSignedAssetName {
				content[k] = b
			}
		}
		index, err := v.verifyLegacy(files[CatalogSignatureAssetName], files[OfficialSignedAssetName], content, watermark, len(content) == 1)
		if err != nil {
			return nil, err
		}
		stripPresentation(index)
		return index, nil
	}
	raw := files[SlimIndex]
	if len(files) != 2 || len(raw) == 0 || len(raw) > MaxCatalogIndexBytes || len(files[SlimSignature]) > 4096 {
		return nil, ErrInvalidCatalogBundle
	}
	if _, err := v.verifySignature(files[SlimSignature], raw, SlimIndex); err != nil {
		return nil, err
	}
	var doc slimCatalog
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil || !json.Valid(raw) || doc.SchemaVersion != 2 {
		return nil, fmt.Errorf("%w: invalid slim catalog: %v", ErrInvalidCatalogBundle, err)
	}
	if _, err := time.Parse(time.RFC3339, doc.PublishedAt); err != nil {
		return nil, ErrInvalidCatalogBundle
	}
	idx := CatalogIndexV1{SchemaVersion: 2, SourceID: doc.SourceID, Sequence: doc.Sequence, IssuedAt: doc.PublishedAt}
	for _, p := range doc.Plugins {
		entry, err := p.entry()
		if err != nil {
			return nil, fmt.Errorf("%w: %s: %w", ErrInvalidCatalogBundle, p.ID, err)
		}
		idx.Plugins = append(idx.Plugins, entry)
	}
	return v.validateIndex(idx, nil, watermark)
}

func (p slimPlugin) entry() (CompiledCatalogEntryV1, error) {
	var empty CompiledCatalogEntryV1
	if p.HomepageURL != "" {
		if _, err := parseStrictHTTPS(p.HomepageURL); err != nil {
			return empty, err
		}
	}
	if p.Manifest == nil || len(p.Platforms) == 0 || p.RuntimeRequirement == nil {
		return empty, fmt.Errorf("missing install coordinates")
	}
	artifacts := make(map[PlatformID]DownloadAsset)
	for platform, target := range p.Platforms {
		switch platform {
		case PlatformDarwinArm64, PlatformDarwinX64, PlatformLinuxX64, PlatformLinuxArm64, PlatformWin32X64:
		default:
			return empty, fmt.Errorf("unknown platform %q", platform)
		}
		a := target.ProxyAsset
		if _, err := ValidateCanonicalRelPath(a.EntryPath); err != nil || a.Format != "tar.gz" || a.Size < 1 || a.Size > MaxPluginArchiveBytes {
			return empty, fmt.Errorf("invalid proxy archive")
		}
		artifacts[platform] = a
	}
	dist := p.Runtime
	if dist != nil && dist.Kind == "native-binary" && dist.Asset != nil {
		dist.Format, dist.EntryRelativePath = dist.Asset.Format, dist.Asset.EntryPath
		dist.Asset.Format, dist.Asset.EntryPath = "", ""
	}
	comb := &CertifiedRuntimeCombination{GenerationID: p.GenerationID, Certificate: p.Certificate, Runtime: dist, Companions: p.Companions}
	req := p.RuntimeRequirement
	if dist == nil {
		if req.Kind != "none" {
			return empty, fmt.Errorf("missing runtime")
		}
	} else {
		if req.Kind != "external" || req.ID != dist.RuntimeID || !slices.Contains(req.VerifiedVersions, dist.Version) {
			return empty, fmt.Errorf("runtime does not match requirement")
		}
		if err := verifyCombinationCertificate(comb, nil); err != nil {
			return empty, err
		}
	}
	return CompiledCatalogEntryV1{PluginID: p.ID, DisplayName: p.DisplayName, Tagline: p.Tagline, HomepageURL: p.HomepageURL,
		Stable: CatalogChannelEntry{PluginVersion: p.ProxyVersion, ProtocolRange: p.ProtocolRange, ProcessScope: p.ProcessScope,
			Runtime: req, Manifest: p.Manifest, Artifacts: artifacts, Combination: comb}}, nil
}
