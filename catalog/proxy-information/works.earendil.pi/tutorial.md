# Pi

## 1. What it does in Gian

Run a Pi coding conversation in your workspace with a dedicated CLI process.

## 2. Capabilities and limitations

Text, images, reasoning, tool progress, slash commands and extension dialogs use native RPC. Pi controls its tools. Gian ask and plan presets, Host MCP injection, PA Bots, side chat and browsing external sessions are not provided.

## 3. Runtime architecture

The Go proxy starts `pi --mode rpc`. It does not supply a custom extension or disable existing extensions. It uses the official JSONL protocol, not a modified Pi distribution.

## 4. Installation and dependencies

Use system Pi 1.10.0 or newer in `~/.local/bin/pi` or PATH, or select a Pi-compatible fork. A custom executable must answer `get_state` over `--mode rpc` in an isolated directory. This checks protocol readiness, not credentials or every optional command. The managed candidate uses the standalone Apple silicon archive, including its native resources. It needs no separate Node runtime.

## 5. First use

Configure your provider in Pi. Choose a provider/model pair and a supported thinking level. A prompt handled by an extension can finish without a model response.

## 6. HOME and isolation

The default uses Pi's own agent directory. Keep any existing `PI_CODING_AGENT_DIR` override. A separate agent home selects a different Pi directory. The proxy does not read credential files, rewrite settings or replace Skills, extensions or `mcp.json`.

## 7. Reverse proxies and custom endpoints

Configure endpoints in Pi. The proxy does not issue provider HTTP requests.

## 8. Operational notes

Modern Pi signals completion with `agent_settled`, including after retries or compaction. For older forks without that event, an explicit `agent_end` with `willRetry: false` can complete the turn after one quiet second. A head fork clones Pi history. Earlier live turn boundaries fork before the next user entry. Unverified boundaries are rejected. The original session remains attached to its own process.

## 9. Troubleshooting

Verify the selected CLI version and provider setup in Pi. A version probe is not evidence of authentication. Resume requires the original workspace and Pi session file.
