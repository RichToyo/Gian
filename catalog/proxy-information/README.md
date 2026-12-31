# Proxy information source

This directory holds tutorials, release history and review evidence. The signed schema 2 Catalog contains the index and signature only. Updating this source does not publish a release or change installed versions.

## Which files to read

| Proxy | Basic information and status samples | Product tutorial | Version history |
| --- | --- | --- | --- |
| Claude Code | [Basic information](claude/basic.md) | [Tutorial](claude/tutorial.md) | [Version history](claude/changelog.md) |
| Codex | [Basic information](codex/basic.md) | [Tutorial](codex/tutorial.md) | [Version history](codex/changelog.md) |
| Kimi Code | [Basic information](kimi/basic.md) | [Tutorial](kimi/tutorial.md) | [Version history](kimi/changelog.md) |
| DeepSeek Harness | [Basic information](ai.deepseek.harness/basic.md) | [Tutorial](ai.deepseek.harness/tutorial.md) | [Version history](ai.deepseek.harness/changelog.md) |
| ZCode | [Basic information](com.zhipu.zcode/basic.md) | [Tutorial](com.zhipu.zcode/tutorial.md) | [Version history](com.zhipu.zcode/changelog.md) |
| Grok Build | [Basic information](grok/basic.md) | [Tutorial](grok/tutorial.md) | [Version history](grok/changelog.md) |
| Antigravity | [Basic information](io.gian.antigravity/basic.md) | [Tutorial](io.gian.antigravity/tutorial.md) | [Version history](io.gian.antigravity/changelog.md) |
| MiniMax Code | [Basic information](io.minimax.code/basic.md) | [Tutorial](io.minimax.code/tutorial.md) | [Version history](io.minimax.code/changelog.md) |
| Pi | [Basic information](works.earendil.pi/basic.md) | [Tutorial](works.earendil.pi/tutorial.md) | [Version history](works.earendil.pi/changelog.md) |

All nine tutorials use the same nine chapters. Capabilities, runtime behavior, and limits follow each implementation.

## Boundaries of this draft

- Basic information keeps three fields: Runtime path, Runtime version, and Proxy version. Status samples in each basic.md are for reviewers. They are not extra fields stuffed into the UI as one page.
- Tutorial prose is for people using Gian. Source, evidence, and migration rules stay in this directory's appendix. Users do not need the certification matrix to operate the product.
- The release-combination snapshot uses published Proxy certification records and keeps combinations from the previous signed Catalog that were not updated. It does not mean this machine has that Runtime installed.
- Version history merges old and new repository distributions of the same version. A migration is not a new Proxy version. Withdrawn 0.4.0 is not an available version.
- Most old Releases only have a whole-repository compare link. That is not a detailed changelog for one Proxy. Historical release dates, protocols, and CLI declarations have evidence. Feature changes that cannot be attributed stay unrecorded. Do not invent Added or Fixed notes.

## Review focus

1. Can a user install, create an Agent, configure HOME, sign in the first time, and update from the tutorial alone?
2. Can they tell a Gian Proxy, a vendor Runtime, and an LLM reverse proxy apart?
3. Can they tell "Proxy present, Runtime not installed", "new HOME not signed in", and "upstream Runtime incompatible" apart?
4. Are the DeepSeek Harness Bridge and Kimi's different distributions stated clearly?
5. Is version history specific and traceable, and does it leave unknown history unknown?

## Files used by implementation and publication

- `localizations.json`: display names and taglines for all nine Proxies. The legacy `en` and `zh-CN` keys both carry the same English product copy.
- [Information and publication contract](CONTRACT.md): field sources, the three-line display, validation rules, legacy migration, and acceptance.
- Each Proxy's changelog.json is the only structured history. changelog.md is the review projection. Do not maintain two histories.
- [Content validator](validate.mjs): check history order, release dates and digests, the nine-chapter structure and Markdown projection consistency before export.
- [v1 body projection](project.mjs): setup is tutorial chapters 1–4, usage is chapters 5–8, and troubleshooting is chapter 9. The current UI renders them in order as the full tutorial. overview publishes the full version-history Markdown. A separate version-history view still needs a consumer.
- [Evidence notes](evidence/README.md): collection scope, source tiers, and known gaps.
- [Current release combinations](evidence/current-combinations.json).
- [Public Release records](evidence/releases.json), [historical Manifests](evidence/manifests.json), and [DeepSeek Harness Bridge versions](evidence/dsh-bridge-versions.json).

Do not invent unpublished versions to fill gaps in historical numbering. The Catalog 95 review covers 190 versions and 193 public distributions. For 28 older versions only metadata is available.

The validator is read-only unless `--render` is passed. That flag regenerates changelog.md from changelog.json. It reuses the repository's locked SemVer and Markdown parser. It does not add a new dependency set.

English source text here is not a signed Catalog release. Existing RichLogic release tags, digests, and Manifest URLs stay the published coordinates.
