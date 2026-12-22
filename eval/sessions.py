#!/usr/bin/env python3
"""Real-use check from Claude Code transcripts (stdlib only).

Compares two date ranges of main-session turns: context size per turn (the token
driver), input tokens per turn, compactions and their time. Use it to check a
change on real work, for example the week before and after `install --compact-window`:

    python3 eval/sessions.py 2026-12-04 2026-12-11 2026-12-18

Optional --replay W: replays the first range as if Claude Code had compacted at W
tokens (compaction reads the whole context, restart at the smallest context seen,
at most 60K, + 12K).
"""
import argparse, glob, json, os
from datetime import datetime, timezone

ap = argparse.ArgumentParser()
ap.add_argument("start"); ap.add_argument("mid"); ap.add_argument("end")
ap.add_argument("--replay", type=int, action="append", default=[])
a = ap.parse_args()
d = lambda s: datetime.fromisoformat(s).replace(tzinfo=timezone.utc)
r1, r2 = (d(a.start), d(a.mid)), (d(a.mid), d(a.end))

def turns(rng):
    out = []
    for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
        if os.path.getmtime(f) < rng[0].timestamp(): continue
        seq, comp, seen = [], [], set()
        for line in open(f, errors="ignore"):
            if '"assistant"' not in line and "compactMetadata" not in line: continue
            try: x = json.loads(line)
            except Exception: continue
            ts = x.get("timestamp")
            if not ts or not (rng[0] <= datetime.fromisoformat(ts.replace("Z", "+00:00")) < rng[1]): continue
            md = x.get("compactMetadata")
            if isinstance(md, dict) and isinstance(md.get("durationMs"), (int, float)): comp.append(md["durationMs"] / 1000)
            if x.get("type") != "assistant" or x.get("isSidechain"): continue
            # One API message is written as one record per content block: count it once.
            mid = (x.get("message") or {}).get("id")
            if mid in seen: continue
            seen.add(mid)
            u = (x.get("message") or {}).get("usage") or {}
            c = sum(u.get(k, 0) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            if c: seq.append(c)
        if seq or comp: out.append((seq, comp))
    return out

def show(name, data):
    ctx = sorted(c for s, _ in data for c in s); comp = [t for _, cs in data for t in cs]
    if not ctx: print(f"{name}: no turns"); return
    q = lambda p: ctx[int(p * (len(ctx) - 1))]
    print(f"{name}: turns={len(ctx)} input/turn mean={sum(ctx)/len(ctx):,.0f} p50={q(.5):,} p90={q(.9):,}; compactions={len(comp)} ({sum(comp)/60:.0f} min)")

d1, d2 = turns(r1), turns(r2)
show(f"{a.start}..{a.mid}", d1); show(f"{a.mid}..{a.end}", d2)
for W in a.replay:
    seqs = [s for s, _ in d1 if len(s) >= 10]; actual = sum(map(sum, seqs)); sim = 0
    for s in seqs:
        # A range can start mid-session: restart at the smallest context seen,
        # capped at 60K (real first turns: p50 14K, p90 69K).
        base = min(min(s), 60_000); prev = ctx = s[0]
        for obs in s:
            ctx += max(obs - prev if obs >= prev else obs - base, 0); prev = obs
            if ctx > W: sim += ctx; ctx = base + 12_000
            sim += ctx
    print(f"replay of first range at W={W:,}: input {100 * (1 - sim / max(actual, 1)):.0f}% less")
