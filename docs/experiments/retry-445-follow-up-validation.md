# Independent test of the #445/#469 retry follow-up (e67b08c against 5d62e64)

Tester: a test sub-agent, not the author of e67b08c. Local only: no server, no live data, no held-out seeds, no paid calls, no production edits.

## 1. Prespecification (committed BEFORE reading the e67b08c diff of `brain/autopilot/retry.js`, its tests or `retry-445-follow-up.md`)

Read before writing this: `CLAUDE.md`, issues #445 and #469, the commit title of e67b08c ("Keep retry escalation through expiry and bound failed wood sightings"),
the base (5d62e64) `retry.js`, the base `test/retry-validation.lib.js`, `tools/offline/lib/replay-sim.js`, `retries.js` (unchanged by e67b08c) and the earlier
validation report (objections E1: a restart after an escalated hold expires drops the escalation; E2: uncuttable logs in view reopen an escalated hold, 6/hour).

### Harness

Two levels, both new code in my own files:

* **Pure policy** (`createPolicy` from `brain/autopilot/retry.js`, injected clock, `snapshot()`/`restore()` as a restart): exact boundaries a cadence cannot hit.
* **Production picker** (`goals.js` + `commit.js` + `retries.js` + `retry.js`) played by the unmodified `replay-sim.js` on a fake clock, the 6 development jitter seeds,
  evaluator-side getters for time-varying worlds. Base 5d62e64 runs from a disposable temp copy of the harness with the base `retry.js` blob (the only production file e67b08c changes).

### New synthetic cases (not the house 10/30, apple, or 3 h / 5 h / 7 h 20 returns of the earlier validation)

| Id | World (wood fails `no-target` until the real return) | Restart cadences |
| --- | --- | --- |
| F1 | **Flicker then real visible timber**: uncuttable logs in view 6 min of every 17 (no bag churn); at 4 h 40 real harvestable logs appear (in view and `wood` works) | 0, 23, 46, 61 min |
| F2 | **Flicker then bag gain**: as F1, but at 4 h 40 another step hands over `spruce_log` (a different log kind than the step gathers); `wood` works from then on, nothing new in view | 0, 23, 46, 61 min |
| F3 | **Constant false sighting then real**: uncuttable logs in view all the time from 1 h; real return (wood works) at 6 h 10, nothing new visible | 0, 46 min |
| F4 | **Positive control**: no false sighting, real visible return at 4 h 40 | 0, 46 min |

Each runs 9 h with `storage` (every 5 min) and a productive `farm` chore (every 10 min, gains wheat), plus an unrelated `forage` step that gains a new kind every 19 min.

Pure-policy cases:

* B1 escalate `wood`, then snapshot/restore at `until - 1 ms`, `until`, `until + 1 ms`, `until + 30 min`; the next unchanged failure must stay escalated (episodes and reopens kept).
* B2 escalated `wood`, a false sighting (log in view, step still fails) repeated N times: count reopens/failed attempts per hour; then a real wood gain in the bag must reopen at the next look.
* B3 B2 with a restore between the false sightings: the sighting bound must not reset to zero on restart.
* B4 another step (`coal`, `storage`) is never held or delayed by the `wood` record; an exempt step is never held.

### Metrics (existing criteria; ledger only, never the bot's self-report)

| Id | Metric | Pass |
| --- | --- | --- |
| M1 | worst unproductive `wood` runs in any full 60-min window after the first hour, before the real return | <= 2 every seed |
| M2v | real visible timber or a log bag gain: return to first productive `wood` | <= 10 min every seed |
| M2i | real return with nothing new visible (F3) | <= 65 min every seed |
| M3 | `storage` and `farm`: longest gap after the first hour <= 30 min, >= 1 per hour, run count >= 0.85 x base | every seed |
| FA | failed `wood` attempts in total and per hour (reported for both policies, no threshold) | report |

### What would count as an objection

An M1 breach in F1/F2/F3 on the repaired checkout at any cadence; M2 missed or never reached; starvation; a pure-policy boundary where escalation or the sighting bound is lost
on restore; or base passing everything (then my cases are too weak, and I say so).
Evidence is decision-level simulation only. Nothing here is proof about Minecraft.

## 2. Results (2026-12-12; production code at e67b08c, the plan commit 4d56f27 (rebased as b720647) adds only this file)

Read after the plan was committed: the e67b08c diff. The fix keeps a non-stale escalated record through expiry on restore, and adds a `logTried` bit: after one wood failure
with a log in view, a later sighting cannot reopen an escalated hold (a timber or plank gain still can). Both reach the checkpoint.

**Verdict.** The follow-up does what it claims for the cases it was written against, and my fresh variants of those cases agree: no breach of the bound in any prespecified case or restart phase,
no starvation. It costs recovery latency when real timber shows up only *in view* after a false sighting (O3, documented by the author, now measured).
Two gaps remain when a false sighting fails as "ran, nothing gained" rather than `no-target` (O1, O2). Both exist on the base as well, so they are not regressions, but the follow-up does not close them.
All of this is decision-level simulation. None of it shows how the real wood step behaves in Minecraft.

### Pure policy (`test/autopilot.retry.followup.test.js`, under a second, 7 pass + 2 todo; base 5d62e64: 1 pass, 6 fail, 2 todo)

| Case | Repaired | Base |
| --- | --- | --- |
| B1 restart at until-1 ms, until, until+1 ms, a 2 ms outage over until, until+30 min, a 40-min outage over until: the next unchanged failure stays escalated with counters kept and a 45-min hold | pass | fail (E1) |
| B1b escalation forgotten only when the record is stale (kept 2 h 59 after the last failure, dropped at 3 h 01) | pass | fail (dropped at expiry) |
| B2 one false sighting, then 4 clock probes out of view each followed by a sighting: 0 wakes; a `spruce_log` gain reopens at once; success clears the record | pass | fail |
| B2b a real tree in view right after a probe that failed out of view: **waits 44 min** for the clock | pass (tradeoff) | fail (base wakes at once) |
| B3 the spent sighting survives a restart, and a restart at expiry plus a probe out of view | pass | fail |
| B3b a checkpoint without `logTried` grants at most one extra sighting | pass | fail |
| B4 `coal`, `storage`, `farm`, `whimsy`, `mission-*`, `retry-*` never held by the wood record; `whimsy` never held after 5 failures | pass | pass |
| B5 (added) false sightings fail as "ran, nothing gained": wood runs/hour over 8 h | **3.00 (todo)** | 3.88 |
| B6 (added) escalated wood whose last failure was "ran, nothing gained" reopens on a log in the bag | **no (todo)** | no |

### Production picker (`test/retry-follow-up.run.js`; 228 runs, 9 h each, 6 dev seeds, 286 s; all reached the horizon, 0 boundary leaks; per-seed data in [the JSON](retry-445-follow-up-validation.json))

Ranges are over the 6 seeds. Failed/h is failed `wood` runs per hour before the real return (FA). Latency is from the real return to the first productive `wood` run.

| Case | Restarts (min) | M1 repaired | M1 base | Failed/h repaired | Failed/h base | Latency repaired | Latency base |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F1 flicker 6/17, real visible timber at 4 h 40 | 0 / 23 / 46 / 61 | **2** in all | 4–6 / 7 / 7 / 7 | 2.14–2.36 | 3.43–4.07 | **42–45 min (M2v miss)** | 3.4–6.3 (one 37.5) |
| F1 without churn | 0 / 46 | 2 | 6 / 7 | 2.36 | 3.86–4.07 | 44 min (miss) | 3.5–37.5 |
| F2 flicker, then a `spruce_log` gift (every 15 min) | 0 / 23 / 46 / 61 | **2** | 6 / 7 / 7 / 7 | 2.36 | 3.86–4.07 | 10.6–11.1 from return, **0.1 from the gift** | 3.4–6.8, 0.1 |
| F3 constant uncuttable logs from 1 h, invisible return at 6 h 10 | 0 / 46 | 2 | 2 | 1.95–2.11 | 2.11 | 8.1–8.5 (M2i pass) | 8.1–8.2 |
| F4 positive control, no false sighting | 0 / 46 | 2 | 2 | 2.36 | 2.36 | 0–3.1 | 0–3.1 |
| F5 (added) flicker failing as ran-nothing, then gift | 0 / 23 / 46 | **4 / 8 / 7** | 6–8 / 8 / 8 | 3.64–4.5 | 4.5–4.93 | gift→run 0.1 / 10–11 / 0.1 | 11–27 |
| F5 without churn (added) | 0 / 46 | **6 / 7** | 4 / 8 | 4.07 / 4.29 | 4.5 / 4.93 | gift→run 0.1–15.8 / 0.1 | 11–28 |

M1 after the real return was 0 in every run of both policies. M3: in every cell the longest `storage` gap after the first hour was 6.0–6.9 min, the longest `farm` gap 11.7–13.0 min,
at least 10 `storage` runs in every hour, and the repaired run counts were 99.3% or more of the base's (e.g. F1 at 23 min: 547 vs 542 storage, 276 vs 270 farm). No starvation.

### Prespecified checks

| Check | Result |
| --- | --- |
| M1 in F1/F2/F3 at every cadence | **pass** (2 on every seed); base fails F1/F2 (4–7), so the cases discriminate |
| M2v F1 (real timber in view) | **fail**: 42–45 min on every seed and cadence (O3) |
| M2v F2 (bag gain) | 10.6–11.1 min from the return: a marginal miss that comes from my 15-min gift cadence; 0.1 min from the gain itself |
| M2i F3 | pass, 8.1–8.5 min |
| M3 | pass |
| B1–B4 boundaries | pass |
| Base passing everything | no: base fails M1 in F1/F2 and B1–B3b |

### Objections

**O3 (prespecified M2v miss; the author's documented tradeoff, now priced).** After one failed view, a real tree that only appears in view waits for the clock probe: 42–45 min on the
production picker (F1, all 36 runs), 44 min in the pure policy (B2b), against 3.4 to 37.5 min on base. Across the 36 matched cases, the median additional delay was 40.4 minutes. The picker avoided roughly 1.1 to 1.7 failed runs per hour before the return. In the fixture the bot keeps working (storage and farm unchanged), so the cost is late wood, not lost time. Whether 40 minutes
matters depends on what waits for the wood. A real tree beside a log house is exactly the case a presence bit cannot tell apart.

**O1 (added after reading the fix; pre-existing, not closed).** The simulation models a failed gather when an uncuttable log is in view. In production, both `wood` (via `ensureWoodForTools`) and `wood-stock` use `S.chopTree`. Their failure reports include step-specific reasons and can include navigation outcomes. The gather preflight alone cannot establish the actual failure code. When the simulated code alternates between `no-target` (out of view) and `no-effect` (in view), each switch starts a new record. `no-effect` has one free retry, and once the episode is 2 h old a code switch
starts a fresh, unescalated episode, which reopens sighting and route wakes. The `logTried` bit survives, but it only gates escalated `no-target`/`unreachable` records. Measured: F5 M1 = 4 to 8
per hour on the repaired checkout (base 4 to 8), B5 3.0/h over 8 h (base 3.9). In F5 without churn and without restarts the repaired checkout is worse than base on M1 (6 vs 4), though it fails less in total (4.07 vs 4.5/h).
The model of the real wood step is an assumption: `wood` calls `ensureWoodForTools`, and I did not trace which contract result it records near an uncuttable log.

**O2 (added; pre-existing).** The log-gain wake is keyed to codes `no-target` and `unreachable`. An escalated wood record whose last failure was `no-effect` ignores a log in the bag (B6),
so recovery waits for the clock: 10 to 16 min from the gift in some F5 cells (base 11 to 28).

**Scope notes.** The main wood source in play is `wood-stock` (`brain/autopilot/plan.js`), not `wood` (`goals.js`, only before the first pickaxe). Both the repair and this follow-up are
keyed to the id `wood`, so neither the sighting bound nor the log-gain wake applies to `wood-stock`. A checkpoint is forgotten 3 h after the last failure (B1b), so an outage longer than that
drops escalation by design.

### Reproduce

```
$env:NODE_PATH = (Resolve-Path -LiteralPath './node_modules').Path
node --test test/autopilot.retry.followup.test.js         # < 1 s: 7 pass, 2 todo (O1, O2)
node test/retry-follow-up.run.js > out.json               # about 5 min; --quick runs 2 seeds in about 90 s
```

### What transfers

* A fix keyed to one failure code misses the same symptom under a neighbouring code. List every code the real producer can emit for the situation before writing the fix (transferable).
* Price a tradeoff in the unit the user feels (here, minutes until the resource is used), not only in the unit the bound is written in (failed runs per hour).
* Test restart boundaries at the pure layer, where `until - 1 ms`, `until` and `until + 1 ms` are cheap. A restart cadence only reaches the phases it happens to hit.
