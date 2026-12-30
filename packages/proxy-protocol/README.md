# Gian Proxy Protocol

The versioned JavaScript/TypeScript contract shared by Gian Host and its Proxy
implementations. Node.js 24 is the supported delivery runtime.

## Public package

Public source and new package releases use `RichToyo/Gian`. Version 1.0.3
and later use immutable `proxy-protocol-vX.Y.Z` releases containing
`gian-proxy-protocol-X.Y.Z.tgz`, `protocol-package.json` and `SHA256SUMS`.
Existing versions through 1.0.2 retain their original `RichLogic/Gian` assets.
Consumers use the exact archive URL and lockfile integrity, not a branch,
`latest` URL, private checkout or temporary GitHub CDN URL. The package does
not require npm registry publication or authentication to download.

```ts
import { PROTOCOL_NAME, SUPPORTED_PROTOCOL_VERSIONS } from '@gian/proxy-protocol';
import { manifestSchema } from '@gian/proxy-protocol/schemas';
import { HostProtocolValidator } from '@gian/proxy-protocol/conformance';
import { isRuntimeBootstrapOffer } from '@gian/proxy-protocol/node';
```

The archive contains compiled implementation, declarations and exact runtime
dependency versions. It does not contain an Agent CLI, credentials, a Host,
Proxy executables or an App. The `node` subpath is explicitly Node-only; the
root also exports Node-backed helpers and is not a browser compatibility claim.

Package SemVer is independent of the `gian.proxy` wire versions. A package
upgrade does not grant support for a wire version or optional capability that
the peer did not negotiate.

## Session tool profiles

The optional `session.create.params.toolProfile` is `full` (default) or
`host_only`. Omit it for older proxies. Unknown values including null are
invalid parameters. The default does not change provider arguments, session
snapshots or replay identity. A restricted session must be fresh; do not
attach native history or fork it. Its create and get snapshots must identify
`session.toolProfile: "host_only"`. Never retry a refusal as a normal session.

Initialize capabilities remain a map of positive integer revisions:
`session.toolProfile: 1` and one of `session.toolProfile.host_only.strict: 1`
or `session.toolProfile.host_only.best_effort: 1`. Use
`hostOnlyToolProfileSupport` to read the tier. It is not an S1 admission check.
The optional `session.reportedTools` is the agent's inventory, not the proxy's
list of configured servers. After launch the Host must check it via
`session.get` before accepting output. `hasHostOnlyToolProof` compares it
against independently known tool names and rejects missing evidence,
duplicates, extra or absent tools, and non-strict tiers. Close on failure.
Supply sensitive instructions via input, not custom arguments or CLI flags.

| Proxy | Enforcement | Limits |
| --- | --- | --- |
| Claude | strict | Empty built-ins, no settings sources, hooks, slash commands, custom arguments or session persistence. The first stream init supplies evidence. Managed policy or missing proof disqualifies the session. |
| Codex | best_effort | Ephemeral read-only sandbox, no approvals, notify commands or inherited MCP. `session.toolProfile.host_only.residual.localRead` means local file, directory, search or image reads may remain available depending on the runtime. No complete inventory. |
| Antigravity | best_effort | Qualified isolated worker, sandbox and request review. Only relay-listed tools can receive a one-time grant. `session.toolProfile.host_only.residual.resourcesAndTasks` covers `list_resources`, `read_resource` and `manage_task`. No complete inventory or no-save guarantee. |
| DSH | best_effort | Requires an advertised read-only preset. The bridge's approval title is generated from the native tool name. Neither an isolated tool inventory nor ephemeral storage is guaranteed. |
| Kimi | best_effort | ACP default approval mode only, no Web fallback. Ambiguous permission metadata is refused. Native reads and persistence cannot be ruled out. |
| ZCode | best_effort | Plan mode, one-time grants only for attached MCP names on the active turn. Provider storage and unprompted tools are not controlled. |

Permission filters cannot block actions for which a runtime never asks.
Best-effort sessions are for contract validation, not System 1 traffic.

## Cancellation input requirements

SDK 1.0.2 keeps the released 1.0.1 required-input rules by default. A Proxy
whose native Runtime can cancel an interaction without answers may declare
only those advertised action IDs in the existing opaque context extension:

```ts
context: { 'gian.cancelInputOptionalActions': ['decline'] }
```

Other actions, including rejection with required feedback, retain input
validation. Unknown actions and invalid supplied values remain rejected.
This optional metadata changes neither wire negotiation nor the required
request fields; existing Proxies can keep their SDK and artifact versions.
