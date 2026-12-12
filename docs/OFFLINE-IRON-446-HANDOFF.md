# Iron shaft access across task changes

Development evidence for #439 and #446, 2026-12-12 UTC. Base 6038545, [earlier trials](OFFLINE-IRON-446-MERGED.md) on 7f0157c90. Implementation frozen at 50d29dc0aaa7ab5d1cf9f9af8e1f9d187a2fc3b1.

## Three refusals in 133205

The same failure string covers several decisions. Times below come from the journal and runlog, positions from observations and samples. The final registry was written again after mission failure, so its final reason cannot be treated as a snapshot of every attempt.

| Iron result UTC | Evidence before the fallback climb | Interpretation |
| --- | --- | --- |
| 13:37:19.277 | 2.245 s from the surface, retry observation at (9.9,64,3.4). The shaft still ended at Y48. | Surface entry failed before pursue extended anything. Drift out of the column is plausible. There is no tick trace to identify the exact motion. |
| 13:39:21.342 | Pursue ended at (10.5,40,3.7). Iron began there, then climbed to (11.6,64,3.2) in 10.749 s. | The body was one below the last placed ladder. The old writer closed a failed hang without a pending checkpoint. The reader correctly refused extraction. |
| 13:41:42.275 | From (6,64,2), sampled at Y52.97, 41.87, then 46.65 on the way back up. Duration 20.840 s. | This attempt entered the shaft. Sliding through the last ladder into the gap fits. The instantaneous foot block and height at refusal are unknown. |

The placement ledger shows the Y41 ladder at 13:39:06.083, Y40 stone broken at 06.756 and a torch placed in that same cell at 07.026. No Y40 ladder followed. The final registry says Y41, digging false, ladder would not hang at Y40. A second pursue ran after the mission failed. Torch interference is strongly supported, though the ledger does not identify the subsystem that placed it or record a rejected click. In 131651 the expedition continued down to Y28 across multiple successful entries and delivered three. Neither the common first floor cut nor a stale cache alone explains the difference. Iron reloads the nearest registered bottom before entry even when the shaft ID matches.

## Reproduction and changes

The shaft round-trip tests drive the plan's actual pursue and iron steps, ladder writer and reader with scripted world ticks, inventory, movement and a registry that clones on read and write. With a refused placement after two successful rungs, the old writer returned digging false at Y30 with feet at Y29. The fixed writer reserves the column against automatic lighting, checkpoints before each break and after observed placement, and attempts a return on interruption. Iron reads Y30 despite cached Y32, repairs Y29 and branches there. It does not inherit the rest of pursue's ore target. A separate first-break abort leaves a usable checkpoint. Completed extension tests exclude previous ore from cargo.

For older closed records the repair is limited to the owner's exact failed-hang depth, in the column one below an observed ladder. Landing, liquid, torch ownership, visibility and placement checks still apply. Missing backing or an unconfirmed rung cannot authorize extraction. The last 16 ironAccess records capture the cached, targeted and registered levels, entry and ride results when attempted, and observed pose and blocks before recovery.

The independent prismarine-physics test approaches an east-backed shaft from x=11.8 with two ticks per forward command. Before the change it stopped at x=10.196, Y64. Slowing the short surface correction gets it down with the same pulse limit. Ordinary, moving, stationary plate and branch-lip cases also pass. This demonstrates a controller failure mode without establishing the timing in 133205.

171 focused tests passed, zero skipped. With the module paths below, run the following in PowerShell.

~~~powershell
$tests = (Get-ChildItem test -File | Where-Object Name -Match '(pursue|fix-flag-custom-shaft-round-trip|safety.survival|safety.construction|floor-iron|autopilot.mission|fix-step-iron).*\.test\.js$').FullName
node --test $tests
~~~

## Two fresh kept trials

Both passed the scenario. Each expedition was still active with **3 of 16 delivered** and zero cargo at cutoff. Eight completed surface entries reached the requested ladder. Neither run selected pursue, resumed a pending rung, or showed a cache mismatch. The field evidence exercises re-entry only. It cannot establish the handoff repair rate or attribute the successful rides to a particular control pulse.

| Run and mission | Completed Y64 rides, in order | Minimum sampled Y | Final sample and saved stage | Flag weight |
| --- | --- | --- | --- | --- |
| 135525 iron-expedition-mxkhco2w | 48, 36, 32, 32 | 20 | 900.2 s, Y35.12, descend | 3 |
| 141039 iron-expedition-mxkhwrrq | 48, 40, 36, 32 | 24 | 900.1 s, Y38.06, extract | 2 |

Every counted access has a surface start, entered and ride true, matching cached, targeted and registered Y, and a ladder at both the target and the observed feet cell. Excluded initial construction, starts already underground and the unfinished descent toward Y20 at the first cutoff. The second cutoff occurred during tool-kit.

Both ledgers contain the floor dig (2,47,3), then ordinary ore digs (9,32,8) and (9,32,9). In 135525 both ordinary blocks were broken before the second return, but one raw was picked up on a later trip. The last two receipts therefore cannot be assigned individually to those two blocks. In 141039 the two came home together. All five journal receipts were checked, consuming one coal each and exactly as many raw as ingots gained. No additional post-mission finds or smelts were counted. Both bags ended with two ingots after shield crafting.

| Run | Loaded surface sample, s | Checked smelt UTC and receipt | Gain | Saved delivered observed UTC |
| --- | ---: | --- | ---: | --- |
| 135525 | 266.8 | 14:00:14.034 c-mxkhezkd-u | 1 | 1 at 14:00:14.738 |
| 135525 | 598.6 | 14:05:46.092 c-mxkhm3nu-1p | 1 | 2 at 14:05:48.044 |
| 135525 | 730.5 | 14:07:56.870 c-mxkhow5f-1z | 1 | 3 at 14:07:58.555 |
| 141039 | 331.8 | 14:16:34.145 c-mxkhzzds-x | 1 | 1 at 14:16:34.567 |
| 141039 | 737.0 | 14:23:29.102 c-mxki8nqi-1w | 2 | 3 at 14:23:30.160 |

Read-only mission file polls every two seconds ended at result (444 and 449 polls, cap 470). Observation times are transcribed here because the final file keeps the latest checkpoint. Both had minimum sampled HP 20, zero deaths, zero new standing pillars, zero gate blocks and seven log-only torch spacing violations. Each had a 32-block surface filler flag during shelter, a torch spacing flag and one seeds and one restock failure. 135525 also flagged five timeouts within five minutes ending at iron. No completed iron step reported a failure. These are two stochastic runs of one development world, with no reliability, held-out, live or mission completion claim.

## Standalone reproduction

Flat dev-01 seed 1082, condition 4a639f1ea4907015, run key 96a36749d3f2ada5, bed e3c6f82de4, Ozo b7b67a868b2a. Separate 900 s runs from 13:55:25 to 14:10:36 and 14:10:39 to 14:25:51 UTC. Both exited 0 under the normal lock, resource checks, closed-client preflight and 30-second guard. No cache hits, skips, aborts, restarts, fixture or infrastructure errors. No guard overrides, paid calls, live data, deployment or held-out play. No lock remained at inspection.

Kept evidence under ~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-<suffix>/ includes manifest.json, result.json, samples.jsonl, flags.jsonl and bot-shared/ledger/*/OzoOffline.jsonl. Under bot/brain/state compare autopilot-state.json ironAccess, autopilot-missions.json, gate-log.json, runlog/steps.jsonl and journal/*.jsonl. Baselines are under ~/.mc-player-offline/baselines/50d29dc0a-iron-shaft-round-trip-20261212-<suffix>.json.

Run once per trial from the frozen checkout.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
node tools/offline/bed.js baseline --commit 50d29dc0aaa7ab5d1cf9f9af8e1f9d187a2fc3b1 --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~
