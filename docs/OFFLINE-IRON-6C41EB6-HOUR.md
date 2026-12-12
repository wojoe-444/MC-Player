# Dev-01 iron search at 6c41eb6, 2026-12-12 UTC

**One expedition failed at 9 of 16.** The unchanged scenario passed. The [previous hour](OFFLINE-IRON-1AA6092-HOUR.md) ended at 3 of 16. Five ingots here followed two walks past the old 12-block limit. The cost included more weighted flags (15 versus 8) and a longer unsuccessful mission. One stochastic development run per condition cannot establish a causal effect, reliability, held-out performance or suitability for rollout.

## Checked delivery

The only root was iron-expedition-mxknyhc5, episode ep-mxknyhc7-j, created at 17:03:10.661 with zero baseline. Each row below had a loaded return, a checked successful smelt with matching raw loss and ingot gain, and a mission counter increase at home. Each consumed one coal. No other checked iron smelt appeared. A shield and an iron pickaxe spent one and three ingots respectively.

| Smelt time | Journal cid | New | Total | First counter observation |
| --- | --- | ---: | ---: | --- |
| 17:05:08.505 | c-mxko0rpo-u | 1 | 1 | 17:05:09.393 |
| 17:09:20.077 | c-mxko65sd-1l | 1 | 2 | 17:09:20.589 |
| 17:12:54.300 | c-mxkoar7s-21 | 1 | 3 | 17:12:55.654 |
| 17:14:49.347 | c-mxkockc6-25 | 4 | 7 | 17:14:50.231 |
| 17:21:22.577 | c-mxkolfqm-2u | 2 | 9 | 17:21:24.156 |

Play started at 17:00:25. Use the latest observation at or before each boundary. After failure carry forward the verified total because history drops the trip. No raw iron in any of these server samples.

| Minutes | Mission | Delivered | Saved bottom | Sample seconds | Player Y | Bag ingots |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 15 | Extract, zero cargo | 7 | 36 | 898.0 | 36 | 3 |
| 30 | Extract, zero cargo | 9 | 12 | 1798.2 | 12 | 5 |
| 45 | Failed | 9 | 4 | 2699.3 | 20.2 | 5 |
| 60 | Failed | 9 | 4 | 3599.3 | 64 | 5 |

## What the search did

All 29 observed branches started from the registered shaft at (10,64,3). Each entry lists direction, walked length and requested length. Direction 1 goes south, 2 west, 3 north. Novelty counts distinct visible solid positions from entered cuts, including faces later removed. The union across the run was 2,836. There were 431 walked branch steps including repeated prefixes, 13 requests for 20 blocks, nine distinct iron observations, nine ledger ore digs and nine raw pickups. Only the checked receipts above earned delivery.

| Foot Y | Direction and walked/requested | New positions | Raw |
| ---: | --- | ---: | ---: |
| 48 | 1 12/12, 2 7/12, 3 20/20, 1 20/20 | 372 | 1 |
| 44 | 2 12/12, 3 12/12 | 190 | 0 |
| 40 | 1 12/12, 2 20/20, 3 20/20, 1 14/20, 1 17/20, 1 20/20 | 465 | 6 |
| 36 | 2 20/20, 3 20/20, 1 20/20 | 476 | 0 |
| 32 | 2 20/20, 3 12/12, 1 5/12, 1 20/20, 3 20/20 | 475 | 2 |
| 28 | 1 12/12, 2 12/12 | 190 | 0 |
| 24 | 3 12/12, 1 12/12 | 192 | 0 |
| 20 | 2 12/12, 3 12/12, 1 12/12 | 284 | 0 |
| 12 | 3 12/12, 1 12/12 | 192 | 0 |

Floor recovery ended the west branch at Y48. At Y40 the south branch picked up one, two other full searches missed, then the bot returned to that same heading. The ledger shows ore at (11,40,16) and four at Y42 around Z20 and Z21. The two longer walks that stopped at lengths 14 and 17 added just 16 and 24 novel positions. Those searches paid off. At Y36 three long branches exposed 476 new positions without a pickup. The last two pickups came from a short south branch at Y32.

The policy could spend more effort at a productive foot but could only explore down once it left. The final four levels produced 858 new positions without a pickup. The ladder count fell from 35 at Y48 to seven at Y20. A third local probe preceded a short-ladders failure at 17:27:00.033. Following resupply the exhausted level was skipped without another tunnel and the shaft advanced eight rungs. Five ladders remained at Y12. No failed loaded return was observed.

The last active snapshot at 17:30:32.916 had five runs without progress. At 17:31:01.005 history recorded six and closed the root after 26 runs, 1,525.182 seconds charged, one interrupt and four displacements. The iron step reported success two milliseconds later. Saved bottom first changed to Y4 at 17:34:46, after failure. Eleven later iron outcomes returned success without another mission or checked delivery. The remaining gap is how to choose fresh accessible rock after the current safe headings run out. The trial provides no evidence that earlier productivity persists indefinitely.

## Guard and tradeoffs

First raw iron at 261 seconds, back on the surface at 270. Minimum sampled HP 20, zero deaths, zero new standing pillars, 201 still seconds and zero free-still seconds. Final sample at 3602.3 seconds had HP and food both 20 at Y64. Zero gate blocks and 29 log-only torch-spacing violations.

Eleven flags weighed 15. A high pillar-attempt flag at 17:07:00 during iron recorded three jumps looking down with a stone axe and 0.7 blocks gained. A high repeated-failure flag at 17:36:31 recorded ten timeouts in five minutes ending at wood-stock. Nine medium flags covered 32 surface filler blocks, three torch-spacing alerts, two leftover-scaffold alerts and three repeated-timeout alerts. These are detector reports. The trial does not isolate which changes caused the increase.

## Reproduction

[Predeclared protocol](OFFLINE-IRON-SEARCH-PROTOCOL.md) on base 82091f9. Flat dev-01 seed 1082, condition 8b4030f4b062819e as in #539, run a542585469413316, Ozo profile b7b67a868b2a. Bed ee7bd68633 differs from e3c6f82de4 because the experiment switch is recorded in the manifest. No judge or guard changes. Scheduled suite verified by lock owner at 16:19 UTC, released at 17:00:08. Normal lock, closed-client and resource preflight, 30-second guard, no overrides. Baseline 17:00:16.526 to 18:00:29.442, exit 0, no cache hit, restart, abort, fixture or infrastructure error. No remaining lock. No paid calls, live data, deployment, held-out trials or mid-run tuning.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$env:AUTOPILOT_IRON_SEARCH = '1'
node tools/offline/bed.js baseline --commit 6c41eb621803fdbc2afca5dff33fa3555c96b895 --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --scale 4 --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~

Local artifacts under ~/.mc-player-offline include baselines/6c41eb621-iron-shaft-round-trip-20261212-170016.json and runs/iron-shaft-round-trip-20261212-170017/. See manifest.json, samples.jsonl, flags.jsonl, result.json, bot-shared/ledger/a7a4/OzoOffline.jsonl and bot/brain/state/ including gate-log.json, autopilot-missions.json and journal/2026-12-12.jsonl.

An independent observer read this run only every two seconds, retaining changes and periodic samples in search-observations.jsonl (162 rows, last retained poll index 1770). Deduplicate latest branch by branch.at across rows to recover observations beyond the rolling 24. Sum novel and independently union views. Polling can miss brief states. Last retained observation at 17:59:33.544 was checked against final state and the journal.
