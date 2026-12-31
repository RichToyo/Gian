# MiniMax Code

## 1. What it does in Gian

MiniMax Code runs coding conversations and PA bots in the selected workspace. The proxy sends text and returns reasoning, text, tool activity and approval requests.

## 2. Capabilities and limitations

The runtime supports Streamable HTTP MCP, session discovery, resuming earlier work and steering an active prompt. A side question uses the last settled reply, not a separate persistent conversation. File uploads and historical replay are not advertised.

## 3. Runtime architecture

One Go proxy supervises one direct `mcode acp` process per live session. The managed macOS arm64 runtime includes Node 24.24.0 and the matching ABI 137 SQLite binding. No bootstrap package is used.

## 4. Installation and dependencies

Choose a managed runtime when available or select an existing `mcode` executable from [MiniMax Code on npm](https://www.npmjs.com/package/@minimax-ai/code). For a local install, use Node 24 and `npm install -g @minimax-ai/code@0.9.4`. The optional native SQLite dependency must be installed and loadable.

## 5. First use

For OAuth or a Token Plan, run `mcode login --region cn` or `mcode login --region global` in the agent environment. Add `--no-browser` to print the sign-in link instead. The CLI also supports `mcode acp login`. For an API key, configure `MCODE_PROVIDER_API_KEY` as a secret, never a command line argument. Set the proxy selector `MCODE_REGION` to `global` or `cn` for explicit ACP authentication. API key authentication defaults to China; normal login uses the CLI's saved region.

## 6. HOME and isolation

Use a separate agent home per account. The default CLI data directory is `~/.minimax`. Gian sets `MINIMAX_DATA_DIR` to the selected home for the agent. The CLI owns credentials and can persist its selected API key there.

## 7. Reverse proxies and custom endpoints

Keep the Host loopback endpoint reachable. MCP headers are session credentials. Do not copy them into CLI arguments, prompts, diagnostics or project configuration.

## 8. Operational notes

Select a model before changing thinking effort or context window. Permission mode applies to the ACP process. Use `/btw` followed by a question after a reply has settled. A new native ID is reserved until the first prompt; Gian may recreate a missing empty session, never one with saved turns.

## 9. Troubleshooting

For authentication required, check the account region and sign in using the same agent home. For SQLite startup errors, reinstall the managed runtime or rebuild the native dependency for the local Node ABI. Resume from the original absolute workspace. A PA bot needs an active Host MCP lease and a runtime advertising HTTP support.
