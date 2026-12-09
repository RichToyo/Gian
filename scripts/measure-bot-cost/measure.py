#!/usr/bin/env python3
"""Offline accounting of copied Claude coordinator JSONLs. Never executes a transcript."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
from math import ceil
from pathlib import Path
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
COUNTERS = ("uncached", "write5m", "write1h", "write_unknown", "read", "output")


def price(counts, rates):
    if any(counts[key] and rates[key] is None for key in COUNTERS):
        return None
    return sum(counts[key] * (rates[key] or 0) for key in COUNTERS) / 1_000_000


def usage(row):
    creation = row.get("cache_creation") or {}
    short = creation.get("ephemeral_5m_input_tokens", 0)
    hour = creation.get("ephemeral_1h_input_tokens", 0)
    counters = dict(uncached=row["input_tokens"], read=row["cache_read_input_tokens"],
                    write5m=short, write1h=hour, output=row["output_tokens"],
                    write_unknown=row["cache_creation_input_tokens"] - short - hour)
    if any(type(n) is not int or n < 0 for n in counters.values()):
        raise ValueError("Inconsistent provider usage")
    return Counter(counters)


def percentiles(values):
    ordered = sorted(values)
    return {label: ordered[ceil(len(values) * q) - 1] if ordered else None
            for label, q in [("median", .5), ("p95", .95)]}


def parse(path, model, seen, rates):
    turns = []
    paid = Counter()
    snapshot = None
    tool_names = {}
    with path.open() as stream:
        for line in stream:
            row = json.loads(line)
            if row.get("isSidechain"):
                continue
            kind = row["type"]
            msg = row.get("message", {})
            content = msg.get("content", [])
            if kind == "cost-state":
                snapshot = (row["totalCostUSD"], paid.copy())
            if kind == "user" and row.get("promptSource") == "sdk":
                text = content if isinstance(content, str) else "".join(
                    b.get("text", "") for b in content if b["type"] == "text")
                seed, marker, body = text.partition("</gian-bot>")
                if not marker:
                    seed, body = "", text
                body = body.lstrip()
                stamp = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).astimezone(PACIFIC)
                trigger = "message"
                for item in body.splitlines():
                    if item.startswith("[Gian event / "):
                        fields = item.split(" / ")
                        if len(fields) >= 4:
                            trigger = fields[2] if len(fields[2]) < 64 else "event"
                        break
                turns.append(dict(day=str(stamp.date()), turn=len(turns) + 1, trigger=trigger,
                                  seed_chars=len(seed), event_chars=len(body), tool_chars=0, status_chars=0,
                                  paid_calls=0, rules_copies=int("[Gian bot]" in seed or "[Gian bot rules " in text), calls=[]))
            if not turns:
                continue
            turn = turns[-1]
            if kind == "user" and isinstance(content, list):
                for block in content:
                    if block.get("type") == "tool_result":
                        value = block.get("content", "")
                        size = len(value) if isinstance(value, str) else sum(len(b.get("text", "")) for b in value)
                        turn["tool_chars"] += size
                        if tool_names.get(block.get("tool_use_id"), "").endswith("pa_status"):
                            turn["status_chars"] += size
            if kind != "assistant" or row.get("isApiErrorMessage") or msg.get("model") != model:
                continue
            for block in content:
                if block.get("type") == "tool_use":
                    tool_names[block["id"]] = block["name"]
            if msg["id"] in seen:
                continue
            seen.add(msg["id"])
            counters = usage(msg["usage"])
            turn["calls"].append(counters)
            paid.update(counters)
    reconciliation = None
    if snapshot:
        checkpoint, prior = snapshot
        later = price(paid - prior, rates)
        reconciliation = dict(checkpoint_usd=checkpoint, plus_later_usd=None if later is None else checkpoint + later)
    return turns, reconciliation


def ledger(turns, native, rates, budget, seed_tokens):
    removed = 0
    previous_peak = simulated_peak = 0
    for turn in turns:
        rotate = bool(turn["calls"]) and simulated_peak >= budget
        if rotate:
            removed = max(0, previous_peak - seed_tokens)
        actual, estimated = Counter(), Counter()
        peak = after_peak = 0
        for i, counts in enumerate(turn.pop("calls")):
            actual.update(counts)
            context = sum(counts.values()) - counts["output"]
            after = max(min(context, seed_tokens), context - removed)
            peak = max(peak, context)
            after_peak = max(after_peak, after)
            # First request after rotation pays a cold five-minute write. Others retain
            # the observed cache mix, scaled to projected context. Output is unchanged.
            if rotate and i == 0:
                estimated.update(dict(write5m=after, output=counts["output"]))
            else:
                for key in COUNTERS:
                    ratio = after / context if context and key != "output" else 1
                    estimated[key] += round(counts[key] * ratio)
            turn["paid_calls"] = i + 1
        if turn["paid_calls"]:
            previous_peak, simulated_peak = peak, after_peak
        yield dict(**turn, native=native, peak_input=peak, simulated_rotation=rotate,
                   simulated_peak_input=after_peak, actual=actual, simulated=estimated,
                   usd=price(actual, rates), simulated_usd=price(estimated, rates))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("transcripts", type=Path, nargs="+", help="one copied coordinator file per native session")
    parser.add_argument("--model", default="claude-opus-5-5")
    parser.add_argument("--write1h-rate", type=float, help="verified USD per million one-hour writes")
    parser.add_argument("--budget", type=int, default=100_000)
    parser.add_argument("--seed-tokens", type=int, default=36_000)
    args = parser.parse_args()
    if not 0 < args.seed_tokens < args.budget:
        parser.error("seed tokens must be positive and below budget")
    rates = dict(uncached=4, write5m=5, write1h=args.write1h_rate, write_unknown=None, read=.20, output=20)
    rows, snapshots, seen = [], [], set()
    for native, path in enumerate(args.transcripts, 1):
        turns, snapshot = parse(path, args.model, seen, rates)
        snapshots.append(snapshot)
        rows.extend(ledger(turns, native, rates, args.budget, args.seed_tokens))
    days = defaultdict(list)
    for row in rows:
        days[row["day"]].append(row)
    summary = {}
    for day, group in days.items():
        actual = sum((row["actual"] for row in group), Counter())
        simulated = sum((row["simulated"] for row in group), Counter())
        costs = [row["usd"] for row in group]
        inputs = [sum(row["actual"].values()) - row["actual"]["output"] for row in group]
        summary[day] = dict(prompts=len(group), paid_calls=sum(row.get("paid_calls", 0) for row in group),
                            actual=actual, simulated=simulated, usd=price(actual, rates), simulated_usd=price(simulated, rates),
                            mean_usd_per_prompt=None if None in costs else sum(costs) / len(costs),
                            simulated_rotations=sum(row["simulated_rotation"] for row in group),
                            input_per_prompt=percentiles(inputs), usd_per_prompt=percentiles(costs) if None not in costs else None,
                            highest_cost_turns=[(r["native"], r["turn"], r["usd"]) for r in sorted(
                                group, key=lambda r: r["usd"] or 0, reverse=True)[:5]])
    print(json.dumps(dict(model=args.model, rates=rates, budget=args.budget, seed_tokens=args.seed_tokens,
                          days=summary, sdk_checkpoints=snapshots, ledger=rows), indent=2))


if __name__ == "__main__":
    main()
