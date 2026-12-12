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
