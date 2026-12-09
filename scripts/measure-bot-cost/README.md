# Measure coordinator cost

Run locally on one consented, copied Claude JSONL per native coordinator session, in order. Select a single model and keep Worker transcripts out of the input. No model, Host or external tools are invoked.

```sh
python3 scripts/measure-bot-cost/measure.py /private/tmp/bot-cost/*.jsonl > /tmp/ledger.json
```

The ledger groups tool continuations under the originating SDK prompt in Pacific time. It counts one usage record per paid assistant message ID, including thinking in output. The default model and USD per million token prices match REPORT.md. A one-hour write or unclassified write leaves the cost unknown unless the one-hour price is supplied with `--write1h-rate` and all writes have classified durations. Supply a verified one-hour price for the workload. The SDK checkpoint plus subsequent responses is an independent reconciliation for a single-model transcript.

The simulation holds the paid calls, output, new traffic volume and historical cache mix fixed. When the preceding turn peaked at 100,000 tokens, the next paid turn discards the prior peak context except for a 36,000-token reseed. Its first request buys a cold five-minute write. Later requests retain their observed cache mix, scaled to the estimated context. Change these assumptions with `--budget` and `--seed-tokens`. No savings from shorter rules, events, or TTL are added separately. The simulation cannot establish matched quality, task completion, retrieval cost, latency, or realized savings.

## Integration measurement

1. Stage baseline and candidate with isolated homes, data directories and ports. Script identical owner questions, reminders, approvals, completed and blocked Workers, rotation and restart. Stub external side effects. Pin provider/CLI version, model, effort, tool inventory, input sizes, inter-turn delays, concurrency and day boundary.
2. Capture the same workload with provider-default TTL and in a separate direct Claude API-key pilot with `GIAN_CC_CACHE_TTL=1h`. Inspect observed creation buckets, including the cold 1h write premium. The proxy supplies no fallback credits or keepalive turns. Record mixed/unknown TTL separately.
3. Repeat runs with both short and cold gaps. Record attempts, completed tasks, elapsed and response latency, unresolved questions, exact decisions and locks, linked evidence and any missed blockers. Check DM/group isolation and accepted seed counts across retry and restart.
4. Run the ledger on the copies. Reconcile totals to SDK checkpoints and Host recorder over the same model, sources and boundaries. Confirm rules copies, status and event sizes and rotation peaks from actual assembled inputs. Report absolute USD, USD per native prompt and completed task, median/p95, highest-cost turns, range across repeats, and any differences in task mix or quality.
