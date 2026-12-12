# Offline gameplay evidence for #443 #444 #445 #446: one dev-01 iron round trip per setting (2026-12-11)

Test sub-agent run for the R1 issues of #439. Bot code at main `f98788f` in every arm. **One seed, one run per arm: this shows what happened, not whether a setting helps.**

## Setup

| | |
| --- | --- |
| Bot commit | `f98788ff1e32f6c204a3cde95828459206973214` (all arms; `--commit f98788f`, cached code snapshot in the bed) |
| Bed | the existing guarded localhost bed (`node tools/offline/bed.js baseline ...`): shared bed lock, preflight, 30 s guard, client closed, `--modules` / `--vendor-modules` pointed at the main checkout's `node_modules` |
| Scenario / world | `iron-shaft-round-trip` (15 min, full duration), world set `dev`, `dev-01` (seed 1082, flat, iron 144 at y 24-53). No `acceptance` (held-out) world was used; `acceptance-use.jsonl` does not exist |
| Profile | Ozo, profile hash `b7b67a868b2a`, seed files `5fb0484c687c` (identical in all three manifests) |
| Run settings | `--repeat 1 --fresh` (no cached run reused), native bot randomness (no `--bot-random-seed`) |
| Flags | set only on each arm's own command (inline `env`), never exported: baseline none; shadow `AUTOPILOT_RETRY=shadow`; third `AUTOPILOT_MISSIONS=1` + `AUTOPILOT_RETRY=on` |
| Pairing | all three share `conditionKey 4a639f1ea4907015` (same initial conditions); `runKey`s differ only through the flags |
| Bed availability | free at 21:58 local; no waiting. Another trial held the lock a few minutes earlier; it was not touched. Arms ran back to back 21:58-22:44; the lock was released afterwards |

Run folders (kept by the bed, outside the repo): `~/.mc-player-offline/runs/iron-shaft-round-trip-<id>/` with `result.json`, `manifest.json`, `steps.jsonl`, `samples.jsonl`, `flags.jsonl`, `step-loops.json`, `join-tail.log`. Per-arm reports are in `~/.mc-player-offline/baselines/f98788ff1-iron-shaft-round-trip-<stamp>.{json,md}`.

| arm | run id | baseline report stamp |
| --- | --- | --- |
| baseline (defaults) | `20261212-025839` | `20261212-025838` |
| shadow (`AUTOPILOT_RETRY=shadow`) | `20261212-031358` | `20261212-031357` |
| missions + retry on | `20261212-032913` | `20261212-032912` |

## Outcome classification

All three runs were **valid fixtures** (iron 575 cells, 523 reachable; bed, door, furnace, chest and logs placed as planned), started cleanly, ran the full 902 s, and ended as **`bot-failure`**. There was no `fixture-invalid`, `infra-error` or `aborted` run, no crash, no restart, no death, no pillar left standing, no unexpected exit in `join-tail.log`. Nothing here is a startup or harness problem. Every arm failed the same checks about the bot's play: no raw iron and no return after it.

## Results

| | baseline | shadow | missions + retry on |
| --- | --- | --- | --- |
| Result | FAIL | FAIL | FAIL |
| Failed checks | raw iron; back on surface after iron | **went down (min y 55, need <= 50)**; raw iron; back on surface | raw iron; back on surface |
| Lowest y reached | 46 (at 887 s) | 55 (at 52 s) | 48 (at 344 s) |
| First y <= 60 / below y 50 / below y 40 | 27 s / 874 s / never | 27 s / never / never | 27 s / 341 s / never |
| Time below y 50 (3 s samples) | 18 s | 0 s | 213 s |
| Raw iron or iron in bag | none | none | none |
| Return to surface/home after iron | n/a (no iron) | n/a | n/a |
| Steps (`steps.jsonl` lines) | 25 | 22 | 27 |
| Brain step seconds, largest | iron 537, stone 164, light-home 81 | iron 168, **schematic-build 264**, stone 130, storage-room 127 | iron 333, **tool-kit 303**, stone 111 |
| Shaft record (`registry.json`) | bottom y 45, `end: target`, finished | bottom y 57, `end: ladder would not hang at y56`, digging | bottom y 49, `end: ladder would not hang at y48`, digging |
| Telemetry flags (weighted) | 2 (med: surface_blocks, torch_spacing) | 6 (+ repeated_failure med `5x noPath :iron`, **high** `13x timeout :schematic-build`) | 9 (+ **high** `12x noPath :tool-kit`, **high** oscillating, med idle 120 s with step tool-kit) |
| Standing still (not free time) | 4.3 % | 2.1 % | 23.8 % |
| Repeated step pairs (`step-loops.json`) | shelter\|stone x3 | shelter\|stone x5 | shelter\|stone x3, iron\|mission-hold x2 |
| Deaths / restarts | 0 / 0 | 0 / 0 | 0 / 0 |

### What the artifacts show per arm

* **Baseline.** Below y 60 for 372 s in total (stone-step pits and the shaft), but below y 50 only from 874 s of 902 s: the shaft reached its target bottom (y 45) in the last minutes. No iron.
* **Shadow.** The shaft stopped at y 57 (`ladder would not hang at y56`) and the bot never went below y 55. A `schematic-build` step (the mob-farm job claim, `schematic-claim.json`) then took 264 s (29 % of the run) with 13 timeouts in 5 minutes. Shadow mode is documented as "records, changes nothing", so this divergence cannot be attributed to the flag from this run: the step order differs from the baseline only after the first few minutes, which is also what two baseline runs of a non-deterministic bot would do.
* **Missions + retry on.** Deepest and longest underground of the three (y 48-53 from about 340 s, 213 s below y 50), but also stopped by a shaft that ended with `ladder would not hang at y48`. After that, a `tool-kit` step ran 294 s (651 s to 945 s of the step clock) with 12 `noPath` failures in 5 minutes, an `oscillating` high flag and 120 s of standing still. Mission artifacts do appear (a `pursue` step, two one-second `mission-hold` steps, the `iron|mission-hold` pair), so the mission layer was demonstrably active and made the picker hand `iron` over to a synthetic `mission-hold` step twice (whether that was right cannot be judged without the mission trace). The `pursue` and `mission-hold` steps are mission-layer steps; they are not in the baseline or shadow runs.

## Missing trace evidence (what this run could not show)

* The bed deletes the bot folder after scoring (`--keep` not used). The retry policy's shadow/hold records and the mission trace episodes live in the bot's own state/trace files, so **none of them were kept**. In the artifacts there is no record of what `AUTOPILOT_RETRY=shadow` would have held, whether `on` held or reopened anything, or why `tool-kit` kept failing with `noPath` in the third arm. The only retry/mission signals that survive are indirect (`steps.jsonl`, `step-loops.json`, flags).
* Consequently #445 (retry) has **no direct evidence** from this run, and #444 (missions) has only the indirect evidence above. #443 (skill contracts) is always on; its results are in the bot's history, also not kept. #446 shows the end-to-end mission of this scenario failing at the descent/extraction stage in all arms.
* Candidate follow-up (not done here; out of scope for this task): re-run one arm with `--keep`, or have the bed copy the trace and retry/mission checkpoint files into the run folder, so the next experiment can say why a step was or was not held.

## Honest reading

* 0 of 3 round trips; no arm found iron. A 0/1 result carries a 95 % interval of 0-79 %; there is nothing to compare statistically and **no gain or loss is claimed for any setting**. The differences between arms (min y 46 / 55 / 48; shaft ends at y 45 / 57 / 49) are within what a single non-deterministic run of the bot can produce.
* What is consistent across arms and is a bot-behaviour finding, not a harness one: the shaft frequently stops at `ladder would not hang` (2 of 3 arms, y 56 and y 48) and the bot then spends minutes on other steps; the first time below y 50 came at 341 s, 874 s or never.
* Telemetry weight rose 2 -> 6 -> 9 across the arms, driven by `noPath`/timeout failures in steps unrelated to iron (`schematic-build`, `tool-kit`). One run each; treat as an observation to repeat, not a regression claim.
* The baseline's shaft was the only one that reached its target depth, and it still found no iron before time ran out.

## Limits

* One world (`dev-01`), one run per arm, native randomness, so no paired statistics and no estimate of run-to-run noise. The scenario's own 15-minute limit applies; passing it needs a round trip within 15 minutes.
* Vanilla flat bed world, not Walter's Fabric world. Passing or failing here says nothing about live play.
* Held-out (acceptance) worlds were deliberately not used.
* No bot code, live data, issues, PRs or schedules were changed. Nothing was committed except this file.
