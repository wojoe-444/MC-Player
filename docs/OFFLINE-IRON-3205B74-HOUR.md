# Dev-01 upper corridor revisits, 2026-12-12 UTC

**The only expedition failed at 11 of 16 newly delivered ingots. The unchanged scenario passed.** Both charged revisits got back with one raw iron each, later credited as deliveries eight and nine. Compared with [#540](OFFLINE-IRON-6C41EB6-HOUR.md), delivery rose from 9 to 11 and weighted flags fell from 15 to 6. Still time rose from 201 to 302 seconds. The run had substantial server lag and missing samples. One stochastic development hour per condition cannot isolate an effect or establish reliability, safety rates or readiness for rollout.

## Checked delivery

Root iron-expedition-mxkwj1wm, episode ep-mxkwj1wn-j, began at 21:03:07.366 with baseline zero. Every row has a loaded return, a saved deliver stage, a checked successful smelt in that episode with equal raw loss and ingot gain, and a matching increase in the home delivery counter. Times below are UTC within the 21:00 hour. The first six smelts each consumed one coal. The seventh consumed two oak planks.

| First observed deliver | Smelt | Journal cid | Raw lost / ingots gained | Total | First observed increase |
| --- | --- | --- | ---: | ---: | --- |
| 05:13.584 | 05:24.165 | c-mxkwlqyz-v | 1 | 1 | 05:25.627 |
| 09:46.587 | 10:06.454 | c-mxkwrkxn-1m | 2 | 3 | 10:06.673 |
| 14:01.577 | 14:32.912 | c-mxkwx2f7-26 | 3 | 6 | 14:33.705 |
| 15:27.883 | 15:38.311 | c-mxkwywls-2f | 1 | 7 | 15:39.916 |
| 17:00.229 | 17:10.201 | c-mxkx0vqs-2n | 1 | 8 | 17:10.247 |
| 20:57.283 | 21:08.621 | c-mxkx5zoa-2y | 1 | 9 | 21:09.319 |
| 22:40.002 | 23:02.802 | c-mxkx86z1-34 | 2 | 11 | 23:04.126 |

The shield and iron pickaxe consumed one and three ingots respectively, leaving seven. No failed loaded return, second root or later iron conversion appeared. The two later partial smelts made charcoal.

Play started at 21:00:22 by the runner clock (stdout received at 21:00:22.171). Each checkpoint uses the latest retained state and latest server row at or before the boundary. Carry forward the last verified total after history drops the trip.

| Minutes | State time UTC | Stage | Delivered (vs #540) | Cargo | Saved bottom Y | Sample seconds | Player Y | Bag raw / ingots |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 15 | 21:15:15.851 | Return | 6 (7) | 1 | 40 | 897.6 | 53.21 | 1 / 2 |
| 30 | 21:30:10.431 | Extract | 11 (9) | 0 | 32 | 1797.0 | 44.42 | 0 / 7 |
| 45 | 21:44:53.595 | Descend | 11 (9) | 0 | 32 | 2663.0 | missing | missing |
| 60 | 21:59:49.345 | Failed | 11 (9) | closed | 32 | 3597.6 | 50.87 | 0 / 7 |

The last valid row before minute 45 was at 2600.3 seconds, Y64 with seven ingots and no raw. The empty inventory field on the later null sample is unavailable evidence.

## What the bot explored

One shaft at (10,64,3), supported on the east side. The 18 ordinary branch records below agree with final saved history. Each entry gives direction and walked/requested length. Visible positions count distinct solid coordinates seen from entered cuts, deduplicated across walks. The two upper probes are separate.

| Foot Y | Ordinary branches in order | New positions | Raw pickups |
| ---: | --- | ---: | ---: |
| 48 | S 12/12, W 7/12, N 20/20, S 20/20 | 372 | 1 |
| 44 | W 12/12, N 12/12 | 190 | 0 |
| 40 | S 12/12, W 20/20, N 20/20, S 17/20, S 16/20, S 20/20 | 464 | 6 |
| 36 | N 20/20, S 20/20, W 20/20 | 476 | 0 |
| 32 | S 6/20, W 4/20, N 13/20 | 172 | 2 |

Ordinary branches covered 271 steps including repeats, with 13 requests for 20. West at Y48 recovered a floor ore. The south line at Y40 yielded two, then three, then one on a walk with zero new views. Pickup timing alone cannot identify the source block. Both revisit decisions selected the south 17/20 record at 21:13:27.589 with three pickups and four ore sightings. The approach was along the old corridor from the rung. Both attempts recorded climb, landing, probe, retrace, column and home. No saved unsafe-access decline or failed crossing appeared. The code does not persist every no-candidate or readiness rejection.

| Charged at UTC | Bottom to target | Value | Old prefix | New turn and cells | Views / new | Back at landing UTC | Iron action duration |
| --- | --- | ---: | --- | --- | ---: | --- | ---: |
| 21:16:12.492 | 36 to 40 | 1.0746 | S 12 | W 3 | 24 / 20 | 21:16:29.354 | 46.484 s |
| 21:20:08.267 | 32 to 40 | 0.7604 | S 11 | E 2 | 16 / 12 | 21:20:24.948 | 48.787 s |

Both retraced to the same landing and reentered the shaft loaded. The recorded outward prefixes total 23 blocks, with another 23 implied by returning to the rung. The ledger shows six stone digs and ore at (6,40,15) on the first probe, which ended blocked, then four stone digs and ore at (12,40,15) on the second, which ended on stop. Five new cells added 32 unique views to 1,674 ordinary views. Across both kinds of search there were 1,706 distinct positions, 11 distinct iron sightings, 11 ledger iron ore digs and 11 pickups. #540 recorded 29 branches, 431 steps, 2,836 positions and nine pickups.

## Failure and tradeoffs

The last loaded trip came from Y32. At 21:23:10 and 21:25:19 iron reported no path to the registered shaft bottom. A successful iron step at 21:28:56 broke that streak. The west and north Y32 walks ended at floor discontinuities. There were 19 ladders at both decisions. Three more bottom access failures at 21:30:53, 21:51:09 and 21:53:57 closed the root at 21:53:57.732. History charged 1,660.533 seconds over 29 runs with eight interrupts, four displacements and 15 holds. #540 closed after six runs without progress, 1,525.182 seconds charged and one interrupt. Shadow retry recorded a recommendation at 21:51:09. It did not enforce a delay.

After closure the registry recorded a bottom at Y25 at 21:55:11.957 with “ladder would not hang at y24”. Server samples reached Y24 and a later iron step reported success at 21:57:46.804. The saved mine cache still said Y32. This later discrepancy does not establish why earlier entries failed. The saved ironAccess records in autopilot-state.json narrow the failure to surface entry.

All five failed rides recorded entry inside the shaft column at Y64. Each ended at Y64 just west of the opening, at X 9.801, 9.811, 9.962, 9.808 and 9.800 respectively. The column spans X 10 to 11. Each recorded air at the feet, a ladder at the target and matching cached, requested and registered Y32. None recorded a pending repair. A successful ride between failures two and three reached Y32. These are client observations before fallback. They establish where the controller stopped, but the exact movement and server timing between snapshots remain unknown.

First raw at 279 seconds and surface return at 288, both 18 seconds later than #540. Minimum observed HP 20, zero deaths, zero new standing pillars, zero free-still seconds, final sampled HP and food 20. Zero gate blocks and five log-only torch-spacing violations versus 29 previously. Six medium flags covered 32 surface filler blocks, two torch-spacing alerts, two leftover-scaffold alerts and five timeouts in five minutes ending at wood-stock. #540 had 11 flags including two high severity. No high severity or pillar attempt was flagged here.

The server logged 34 “Can't keep up” warnings. Of 805 sample rows, 109 lacked a position. The largest interval between rows was 42.2 seconds. The journal has a roughly 20-minute gap between outcomes after the 21:31:09 hold. Missing observations limit both stall and safety comparisons. The runner recorded 3,624 elapsed seconds against the unchanged 3,600-second limit. The last sample was at 3597.6 seconds. No extra time was requested.

## Scheduling and reproduction

Followed the [frozen protocol](OFFLINE-IRON-REVISIT-PROTOCOL.md) after the [earlier skip](OFFLINE-IRON-3205B74-REVISIT.md). The revised start rule removed the required clear hour before the next trigger. At 20:21 UTC the offline bed lock belonged to PID 9468, created at 20:19:01, running the scheduled MC-Player tools/offline/bed.js command. Checked the same owner while waiting. Scheduler result 0, release observed 21:00:12, next trigger 22:19. In practice the whole hour fit. No schedule change, lock removal, preemption or guard override.

The local Git object was available. Used the protocol command with sha set to 3205b74e88d8f7df021abb19e89c3b27b5ee6d10 from checkout 5ebb90a. Manifest confirms clean frozen code, missions, search and revisit enabled, retry shadow, Ozo b7b67a868b2a, flat dev-01 seed 1082, condition 8b4030f4b062819e matching #540, run key 91ddc43433113c37, bed 1fa7854e14. One fresh kept scale-4 baseline from 21:00:12.912 to 22:00:53.088, exit 0. Normal lock, client closed, resource preflight and standard 30-second guard. No cache hit, restart, abort, fixture or infrastructure verdict error. Lock free afterward. No reroll, tuning, code, judge or budget change, live or held-out data, deployment or paid call.

Local evidence under ~/.mc-player-offline/ includes baselines/3205b74e8-iron-shaft-round-trip-20261212-210012.json and runs/iron-shaft-round-trip-20261212-210013/. See manifest.json, result.json, samples.jsonl, flags.jsonl, server.log, bot-shared/registry.json, bot-shared/ledger/a7a4/OzoOffline.jsonl and bot/brain/state/ including autopilot-state.json, autopilot-missions.json, gate-log.json and journal/2026-12-12.jsonl.

An independent observer selected the new run by bed owner, timestamp, SHA and world. It polled saved files on a two-second timer with a 2,100-poll and 32 MB cap. revisit-observations.jsonl holds 151 changes or periodic observations through poll 1,615 including a final read (1,439,921 bytes). Seven polls lacked one or both files. Timing varied under load and brief states could be missed. Deduplicate the last three branches and revisit records by their own at timestamps, keeping the latest version. Union views in time order and reconcile against final state and the journal.
