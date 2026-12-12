# Matched offline decisions (#467)

**Simulation only.** The first two raw iron reached the bag in every personal-cache trial. The original failure also returned in every one of those runs. Waiting for a missing pickaxe silenced the failure and left the bag empty. None of these results establishes a durable repair.

## Reproduce

Run from the repository root with dependencies installed. The command builds #466 synthetic sources in temporary folders and prints two JSON failure records. It never updates the capture store. Save stdout to retain the evidence. No production switch, bot, server or model is involved. Omitting this command leaves play unchanged.

```sh
node tools/offline/counterfactual.js
node --test test/offline.counterfactual.test.js test/offline.replay.test.js test/forward.core.test.js
```

Evidence from code commit `da88bc26fcb9e6b3234afe885279b4cf025bc621` on Node 22.23.5, scenario v1, source seed 7, paired jitter seeds 11–15. The fixture commit `abc123456` in the capture is invented. Both profiles use retry off and missions off as captured, a 4,000 picker-call cap, ±10% duration jitter, and zero paid calls. All 35 dispatched runs reached their horizons with zero canary crossings detected as leaks. The commands passed 56 tests.

| Failure and policy in rank order | First step selected | Two iron / 5 | Time to two (ms) | Failed attempts to milestone or deadline | Symptom in full window / 5 |
| --- | --- | ---: | ---: | ---: | ---: |
| Missing tool, original | iron | 0 | — | 39 | 5 |
| 1. Substitute fetch | retrieve | 5 | 42,798–45,557 | 0 | 5 |
| 2. Defer iron, inconclusive | storage | 0 | — | 0 | 0 |
| Upkeep cycle, original | stash | 0 | — | 0 | 5 |
| 1. Substitute fetch | retrieve | 5 | 42,798–45,557 | 0 | 5 |
| 2. Defer stash | iron | 5 | 59,854–63,796 | 0 | 5 |
| 3. Reroute to remembered vein | revisit | 5 | 88,281–94,194 | 0 | 5 |

Missing tool used checkpoint digest `6b7b09261803c451` and 180 minutes. The forward model screened out the mine for lack of a stone pickaxe, skipping all five reroutes. The upkeep cycle used `465c0fa0e5f5206f` and 90 minutes. No food breach was observed. The #455 default work estimates predicted 36 seconds for retrieval and 80 seconds for revisiting. Both fell short of every simulated elapsed time, which includes picker setup. The authored costs are 42 and 90 seconds before jitter.

## What the comparison means

`lib/counterfactual.compare(capture, observations, options)` under `tools/offline` accepts a trusted #466 build or loaded capture with explicit iron steps and physics. It returns a failure record with a `counterfactual` attachment. The attachment carries the original control, ranked explanations, skips, forecast evidence, seed-level observations and ledger digests. The fixture adds two **synthetic observations** of personal sources and evaluator effects before branching. The observations are assumptions common to every arm. Omitting them disables those options. Never derive them from hidden fixture data.

The comparison snapshots the inputs before the first await. Each worker receives its own copy of the rebuilt world, rules, physics and budget. The original runs unchanged. Deferral adds a condition to iron until a pickaxe exists or to stash until two iron exist. Each source intervention asks the real forward model about that single option with no new tunnel authorized. A feasible option adds one due step at the decision slot. The production goals picker still chooses what runs. Earlier urgent steps and the free-time step remain in the list. Neither the planner nor the picker sees the evaluator ledger. #466 supplies fresh temporary state and a fake clock. Worker exit discards learned holds, history, environment changes and module caches.

The evaluator reads completed bag changes through the deadline. A late step earns nothing. A missed milestone has null time. The original must reproduce the symptom and miss the milestone on every seed. Leaks invalidate the comparison. An alternative needs all paired wins, exposure to the requested skill, full runs, no additional failed attempts and no observed food below six before the milestone. Otherwise it is inconclusive. The ordering favors qualifying arms, then more wins, fewer risky pairs and shorter worst observed completion time. Ranges describe these clocks only. They give no confidence about unseen worlds.

Negative controls include a healthy original, a cut-short run, a claimed success without gain, missing effects, unauthorized or hazardous sources, depleted stock, an impossibly short deadline and a late gain. A separate retry-on probe learns an iron hold, runs a sibling with a supplied pickaxe, then reproduces the first ledger exactly. That changed inventory is an isolation test outside the ranking.

## Limits

The milestone is a two-item subgoal, well short of the picker's 32-item target. The full-window count includes failures before pickup. The separate `postMilestone` count checks only subsequent completed steps. A pickup with no later observations is listed as unknown. The ranking measures simulated milestone gains only. Risk measures failed attempts and food only. Movement, death, actual chest access, mining, return home and lasting source depletion are untested. The source logs are synthetic, nearby blocks are cropped, and #466 rebuilds a fresh picker without restoring private runtime timers or learned memory. Repeats vary action costs in execution order, so different actions can consume the same random draw. This evidence supports investigation in an isolated bed. It cannot establish survival performance, authorize play or justify shipping a repair.
