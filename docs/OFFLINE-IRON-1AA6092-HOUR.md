# One hour on dev-01 at 1aa6092

**The only expedition failed at 3 of 16.** The scenario passed because it checks descent, raw iron, return to the surface, deaths and standing pillars. The extra time exposed a mission failure at about 27 minutes and no subsequent delivery through cutoff. This is one stochastic development trial with a 3,600 s limit, a separate condition from the 900 s trials in #538. It gives no reliability, held-out or live estimate.

## Progress on 2026-12-12 UTC

The play clock started at 14:28:48. Root `iron-expedition-mxkimcf5` began at 14:33:46 with baseline zero and episode `ep-mxkimcf7-z`. No other expedition appeared. Positions use the last server sample at or before each checkpoint. Delivery comes from saved mission state reconciled with checked smelts. After failure the table carries forward the final verified total.

| Minutes | Mission | Delivered | Registered bottom | Sample seconds and player Y | Ingots in bag |
| ---: | --- | ---: | ---: | --- | ---: |
| 15 | Active, extract, zero cargo | 2 | 32 | 897.8 at 32 | 1 |
| 30 | Failed, no active root | 3 | 4 | 1797.5 at 63.62 | 2 |
| 45 | Failed, no active root | 3 | 4 | 2698.2 at 4 | 1 |
| 60 | Failed, no active root | 3 | 4 | 3598.8 at 64 | 0 |

All three successful checked iron smelts belong to that episode. Each consumed one raw iron and one coal and gained one ingot. There were zero outside the mission. The ledger records the floor dig at (2,47,3) and two ore digs at (9,32,8) and (9,32,9). Both Y32 digs preceded the second smelt, so individual pickup attribution is uncertain.

| Smelt UTC | Journal receipt | First observed cumulative delivery UTC |
| --- | --- | --- |
| 14:37:05.005 | c-mxkiqdk4-1s | 1 at 14:37:06.389 |
| 14:43:20.643 | c-mxkiyfer-2k | 2 at 14:43:22.102 |
| 14:44:50.922 | c-mxkj0d27-2p | 3 at 14:44:52.532 |

Shield crafting spent one ingot at 14:37:06. After failure, crafting converted two ingots to nuggets, nine nuggets back to an ingot at 15:13:45, then that ingot back to nuggets. None of those conversions earns delivery credit.

## Where progress stopped

- At 14:34:15 iron failed with 48 of 50 ladders. The next attempt established shaft `OzoOffline-10,3` from (10,64,3) to Y48. A length-7 branch recorded floor recovery. The bottom advanced through Y40 and Y36 to Y32. Branch direction 1 there recorded stops at lengths 5 and 4 across the two ore returns.
- At 14:44:53 iron reported no path to the registered bottom. Entry succeeded but the ride failed, ending at (9.805,64,3.442) with air at the feet. Cached, targeted and registered levels agreed at Y32. A later ride from Y48 reached Y32, direction 1 reached length 12, and a surface ride to Y32 succeeded. No pending rung or legacy repair appeared in those observations.
- Run 14 reset the no-progress counter without raising delivery. Runs 15–20 ended at 14:48:09, 14:49:17, 14:51:11, 14:52:28, 14:54:34 and 14:55:56. The third and fifth of these ran short of extension ladders. The other four returned OK and the bottom advanced to Y24, Y20, Y12 and Y4 respectively. Y24 recorded two length-12 branches, Y20 and Y12 three each. The fixture specifies iron Y24–53. Continuing deeper took the bot below that range.
- The last active snapshot at 14:55:13 showed 3 delivered, zero cargo and five runs without progress. At 14:55:56.095 history closed the root with **impossible for now: 6 runs without progress** after 20 runs, 1,078.531 s charged and one interrupt. The final iron step returned OK two milliseconds later. Physical progress down the shaft did not keep the mission alive.

Eight later iron steps returned OK. Two handed directly to pursue at 15:05:23 from (-10,4,3) and 15:13:43 from (10,4,23). A third pursuit followed light-home at 15:22:07 from (-25,64,33). Each reported 48 blocks and zero raw iron. Intervening work separated pursuit from later iron starts. The saved access and branch records stopped changing at 14:55:56, so these later steps do not establish a repaired handoff. The shaft remained closed at Y4. No later sampled raw iron, checked iron smelt or mission restart occurred.

## Safety and run integrity

Minimum sampled HP 20, zero deaths, zero new standing pillars, zero gate blocks and 31 log-only torch spacing violations. Eight medium flags weighed 8 in total. One flagged 32 surface filler blocks, two flagged torch spacing, two flagged leftover scaffolding and three flagged five timeouts in five minutes ending at wood-stock. The stall summary recorded 262 still seconds and zero free-still seconds. The final sample at 3601.8 s was on the surface with HP and food both 20.

Normal lock, resource and closed-client preflight, 30 s guard, no overrides. The scheduled suite was idle and next due at 16:19 UTC. Baseline ran 14:28:39.689–15:28:52.022 UTC, exit 0, no cache hit, restart, abort, fixture or infrastructure error. No lock remained at inspection. No mission, judge or guard changes, paid calls, live data, deployment or held-out play.

## Reproduction and evidence

Flat dev-01 seed 1082, condition `8b4030f4b062819e`, run key `8315647eda688131`, bed `e3c6f82de4`, Ozo profile `b7b67a868b2a`. Run once from the frozen checkout in PowerShell.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
node tools/offline/bed.js baseline --commit 1aa6092fd0fe335ecdbc10ca7dc69b3ed189729b --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --scale 4 --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~

Local baseline under `~/.mc-player-offline/baselines/1aa6092fd-iron-shaft-round-trip-20261212-142839.json`. Kept run under `~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-142840/` contains manifest, result, samples and flags, plus `bot-shared/ledger/a7a4/OzoOffline.jsonl`. Under `bot/brain/state/` see the mission and autopilot state, gate log, runlog and `journal/2026-12-12.jsonl`.

Two observers read only this run's state about every two seconds until result. They wrote separate evidence files in the kept run directory. `diagnostic-snapshots.jsonl` retains 102 mission/history changes and periodic observations from 1,787 polls capped at 1,830. `diagnostic-access.jsonl` retains 91 registry and iron-state snapshots from 1,772 polls capped at 1,810. Both began before mission creation. Brief intermediate states can fall between polls. Retaining the last active checkpoint matters because terminal history preserves the failure reason but omits the trip counter.
