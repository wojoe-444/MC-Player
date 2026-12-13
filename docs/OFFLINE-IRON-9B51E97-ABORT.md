# Dev-01 iron hour at 9b51e97, 13 December 2026 UTC

**Scenario aborted and unjudged. One mission still active at 8/16 verified new ingots.** The normal guard stopped play after a process-list timeout. This does not establish that a game opened. The first iron step started at (2,64,5) after shelter, already at home level near (3,64,3). The run therefore cannot validate #634's underground return from the [previous failure](OFFLINE-IRON-B26803F-ABORT.md). The first blockers were ladder shortages, 3/50 at 08:28:10.965 and 15/50 at 08:29:03.740. The third start progressed.

## Receipts and route

Root iron-expedition-mxll0080 began 08:28:09.120 with baseline zero. All four checked smelts belong to episode ep-mxll0082-k. Loaded delivery observations were at home around (5.5,64,4.5). Each inventory change matches the shipment and subsequent saved counter. No other root or later conversion observed.

| Loaded at home | Checked smelt | Raw change | Ingot change | First observed total |
| --- | --- | ---: | ---: | --- |
| 08:31:17.204 | 08:31:28.753 | -1 | +1 | 1 at 08:31:29.250 |
| 08:35:51.165 | 08:36:10.762 | -2 | +2 | 3 at 08:36:11.258 |
| 08:39:30.728 | 08:40:11.363 | -4 | +4 | 7 at 08:40:12.925 |
| 08:41:39.364 | 08:41:49.082 | -1 | +1 | 8 at 08:41:59.497 |

Runner clock 08:25:00 (stdout received 08:25:00.800). No server samples survived the abort.

| Play minute | Verified | Latest saved evidence | [Previous hour](OFFLINE-IRON-3205B74-HOUR.md) |
| ---: | ---: | --- | ---: |
| 15 | 3 | 08:39:58.859 read, saved 08:39:30.193, Y40 bottom, four awaiting smelt | 6 |
| 30 | unavailable | stopped early | 11 |
| 45 | unavailable | stopped early | 11 |
| 60 | unavailable | stopped early | 11 |

Last mission save 08:45:54.696, extracting at cached bottom Y36, zero cargo. Charged 880.155 seconds in 16 runs, two total failures, three displacements, no interrupts, holds or recorded deaths. Twelve iron starts and eleven outcomes, nine successes. The last start has no outcome.

Shaft (10,64,3) reached Y48, Y44, Y40 and Y36. Ten saved access rows include five explicit surface entries and five successful rides (one to Y48, three to Y40, one to Y36), zero recorded failed rides versus five in the earlier full hour. The other five began underground. The initial descent during construction is separate. Interrupted attempts can escape capture.

Thirteen ordinary branches covered 203 steps and 1,284 distinct views, matching reported novelty. Seven distinct ore sightings and seven pickups, including a recovered floor cut at Y47. Ten length stops, one floor recovery, one clear failure and one stop. One charged revisit from Y36 to Y40 at 08:40:51.162 walked 12 existing steps and cut three new steps. It recorded 24 views (20 additional distinct positions overall), one additional ore and pickup, back at landing at 08:41:08.236, then home with the fourth shipment. Eight ledger ore digs. No additional revisit observed.

## Diagnostics and limits

One child, no relaunch or supervisor restart. The pinned relaunch timeline shows 11.2 seconds from spawn to brain. Require/setup/register/start/first callback took 38/16/3976/524/358 ms, all successful. Across 35 module pairs the largest require was pilot (78 ms), largest setup behavior (2,802 ms), followed by autopilot (188 ms). Module timings are nested within startup. Nineteen gameplay stalls, longest 21.593 seconds during iron ending 08:45:24.156. Longest journal outcome gap 118.960 seconds. The [prior abort analysis](OFFLINE-IRON-B26803F-RELAUNCHES.md) found seven relaunches, 48 stall rows including six startup rows and a largest gameplay block of 34.6 seconds. It lacked equivalent paired probes and separate first-callback evidence.

The [partial-abort reader](OFFLINE-IRON-BASELINE-CANARIES.md) exited 2 with incomplete true. Host recorded 1,332 ticks from 08:23:59.894 to 08:47:59.792, maximum gap 10.502 s. Filesystem recorded 1,206 completed probes from 08:24:15.205 to 08:48:00.749, maximum gap 26.496 s. Both bracketed all 35 non-startup intervals of at least one second, including overlapping callbacks and stalls. Only 18 classified. Ten mixed, two filesystem only, one timer only, five without a slow sample. Seventeen remained unknown under the reader's gap checks. The longest stall was mixed with a 5.851 s host gap and writes of 1.581 and 4.822 s. Neither overlap nor descheduled file calls identify the cause of stalls or the guard timeout. Different trajectories, durations, instrumentation and integrated changes prevent attributing performance to any optimization or estimating reliability.

The abort path exported empty checks and placeholder zero flags. Applying the pinned scorer to retained telemetry gives **two weighted points** for 32 surface filler placements and one leftover scaffold block, versus 18 in the prior abort and six in the earlier full hour. Six logged torch-spacing violations, none blocked. Empty death log, no pillar alert. Server deaths, minimum health, standing pillars and still/free-still time unavailable. Observer retained 73 change or periodic rows from 08:24:15.207 to 08:48:00.760, final poll index 676. The last 16 poll intervals took 65.932 seconds, 33.932 above nominal. Short states may be missing.

## Execution and cleanup

Followed [preregistration 8f1a6f1](OFFLINE-IRON-9B51E97-PROTOCOL.md), the only diff from clean main 9b51e9705ef46450b88477c6f0ecb6b2791b8fe8. Verified scheduled launcher and left 08:19 clear. Last trigger 08:19:05, lock free at 08:20:25 and 08:20:37, no scheduled owner observed. Next 10:19 unchanged. Normal preflight passed with 6,338 MiB RAM and 138,679 MiB disk free in the separate check. Invoked once at 08:22:00, exclusive owner 23464, both 25630 and 25631 on 127.0.0.1 only.

Fresh kept uncached scale-4 iron-shaft-round-trip on flat dev-01 seed 1082, missions/search/revisit on, retry shadow, native randomness. Profile b7b67a868b2a, condition 8b4030f4b062819e, diagnostic bed 3ed1a6aeaa-iron-canaries-v1, run key a8f3e4a6a9f5c6d9. Private run iron-shaft-round-trip-20261213-082359 retains manifest, result, both canaries, hour observations, state, telemetry, journal, ledger, registry and logs.

Runner recorded 1,287 of 3,600 seconds. At 08:47:59.116 guard reported ETIMEDOUT after 96,904 ms, no status, SIGTERM. Runner exited 2 without a baseline verdict. Observer exited 0. Lock free, neither port listening, no remaining identified run processes. No override, reroll, schedule change, user process change, live or held-out access, paid calls or deployment.

## Follow-up attribution from retained callback rows

The 21.593 s gameplay stall coincided with a 21.905 s movement handler registered at `brain/lighting/index.js:60` and the enclosing 21.906 s move event. These measurements overlap and must not be added. The handler can synchronously save route history. No per-call measurement establishes which operation dominated. The dashboard timer also recorded 17.309 s and 13.285 s callbacks on this build, which predates #641. The first overlapped a filesystem probe with a 7.711 s write and 4.285 s rename. The telemetry analysis timer recorded 11.341 s and 8.208 s. These are leads for separate tests, not evidence that a later patch would have prevented the abort.
