# Dev-01 iron timing diagnostic on 387c632

13 December 2026, UTC. **Inconclusive, no go for an hour.** The ordinary runner finished, but the first client timed out, guard coverage had a long gap, lighting timings were unavailable and several gameplay stalls remain unexplained. Scenario **bot-failure**. One iron mission **failed at 0/16**. No performance or reliability inference.

## Execution and guard

Followed [preregistration b957bc3](OFFLINE-IRON-387C632-PROTOCOL.md), the only diff from clean main 387c6324e893bcc4f3ce055a71e7b60aab286fd3 (#655). Verified launcher and two-hour task, last trigger 08:19:05, next 10:19 unchanged. Free lock, closed game, ordinary live/resource preflight passed, 4,058 MiB RAM and 80,962 MiB disk free at separate check. Invoked once at 09:17:25.477, exclusive offline bed owner 37972. Fresh kept uncached iron-shaft-round-trip, scale 1, flat dev-01 seed 1082, native randomness, missions/search/revisit on, retry shadow, both canaries. Profile b7b67a868b2a, condition 4a639f1ea4907015, bed fcbc0103ce-iron-canaries-v1, run d88f2c2bffb5de08. Result and manifest pin the full SHA. Two commits.jsonl rows, one per client, one distinct correct revision 387c6324e.

Suite output received 09:18:58.726, 93.25 s after invocation. Archive extraction observed during setup, no breakdown for the full delay. Clock output received 09:19:39.090, 133.61 s after invocation. Play limit 900 s, recorded 902 s including final sampling. Java 13184 owned both 25630 and 25631 on 127.0.0.1 only. Process snapshots at 09:19:41 and 09:20:15 bracket first check 09:20:09.199 with same Java, supervisor 4700 and client 36368 alive. First check 1,316 ms, markers 0/224/313 ms.

All 26 recorded checks clear with complete nondecreasing start/processes/connections markers within elapsed time. Slowest 15,605 ms at 09:25:10.697, markers 0/245/302 ms. The remaining 15,303 ms is outside the measured query phases, with launch, exit and scheduling unresolved. **115.728 s between check starts** at 09:21:42.334 and 09:23:38.062. Other spacings 30.2-31.9 s. Last check 09:34:22.623. No guard timeout recorded. Clear rows cannot establish continuous coverage.

## Client and observer coverage

Server joined first client at 09:19:38, recorded timeout at 09:22:08 and departure at 09:22:22. Supervisor logged exit code 1 after 248 s (timeline class write-aborted), one automatic child relaunch, zero supervisor restarts. Second joined 09:23:58 and remained until ordinary stop. Startup phases below are require, setup, register, start and first callback in ms. All succeeded. Both clients had 35 complete successful module pairs, nested within startup. Largest module setup was behavior at 4,877 and 400 ms respectively.

| Spawn | PID | Spawn to brain | Phases | First callback |
| --- | ---: | ---: | --- | --- |
| 09:19:31.055 | 36368 | 11.5 s | 28 / 11 / 5814 / 595 / 328 | 09:19:49.376 |
| 09:23:41.785 | 43028 | 20.9 s | 12 / 9 / 6257 / 558 / 466 | 09:24:09.993 |

Untruncated client lag and module rows. No offline-lighting.log or captured slow-save phases. Valid final lighting state and a zero-byte temporary file timestamped 09:23:38. No inference of fast saves or completed pending writes. Async write latency cannot establish main-thread blockage.

**Follow-up from tracked code and serial fixtures.** At 387c632 the offline preload supplied the timing hook used by lighting's deferred flush. It appended only after a terminal callback and only when snapshot, asynchronous write or synchronous rename individually reached 1,000 ms. The synchronous stop path bypassed the hook. No invocation, all phases below threshold, interruption before the callback and loss of the asynchronous append could all leave the file absent. The log reader had no independent count. The historical cause cannot be narrowed further.

Future fresh paired dev iron diagnostics record `clientLag[id].lightingProgress` per PID on normal collection and recorded abort. `ready` confirms preload startup completed. Positive `finished` counts terminal observations including failures and stopped writes. With matching starts and finishes, `lightingTruncated: false` and zero `slow`, no **observed** save qualified. Readiness alone gives no save timing. Missing clients, unmatched markers, sequence gaps, inconsistent slow detail, torn rows and overflow flag incomplete evidence. A forced exit can still lose an entire suffix, even on ordinary runner completion.

The preload appends progress asynchronously outside the measured phases for up to 512 attempts per process plus an overflow marker. Collection reuses the 64 KiB tail and retains up to 32 PID summaries and 128 slow rows. Reproduce with `node --test --test-concurrency=1 test/offline.lighting-progress.test.js test/offline.client-startup.test.js test/offline.client-loss.test.js`.

Ordinary fs-latency reader exited 2. Host 810 ticks 09:18:59.709 to 09:34:41.841, maximum gap 32.334 s. Filesystem 688 probes with matching footer 09:18:59.710 to 09:34:42.237, maximum gap 113.329 s. Of 45 overlapping non-startup windows, 27 mixed, three without a slow sample and 15 unknown, including the longest stall. Overlap does not identify cause.

A follow-up check of the two filesystem rows spanning 09:21:45.716 to 09:23:39.045 splits the 113.329 s gap into 108.162 s between `atMs` and `startMs` around temporary directory creation, 4.107 s in the timed probe (including 3.628 s writing), and 1.060 s until the next tick. The first interval includes the server timeout. It cannot distinguish time spent in the filesystem from worker scheduling delays. The runner checks for live activity after sampling in the same loop, so the 115.728 s gap between checks is distinct from the duration of any single process query.

Independent two-second observer retained 352 polls in search-observations.jsonl from 09:18:59.662 to 09:34:43.807. Computed directly from poll timestamps, outside the timeline reader's default filename. Worst gap 114.521 s ending 09:23:37.992. Longest journal outcome gap 149.820 s. Of 255 server samples, seven lacked positions at t=150.7 through 258.8, largest sample interval 93.1 s. Unknown intervals may hide short states.

## All gameplay stalls over 1.5 seconds

Times are stall ends. Durations in ms. Callback timings are temporal matches only. Rows with partial coverage remain unexplained. Nested handlers and enclosing events describe the same interval. The stall monitor subtracts its nominal 500 ms tick.

| End UTC | Stall | Timed evidence |
| --- | ---: | --- |
| 09:23:38.602 | 113602 | Unexplained in part. End event 66620 including placed.js line 147 handler 66557, leaving about 47 s |
| 09:24:20.491 | 4490 | watchdog.js line 152 timer 4545 |
| 09:24:27.835 | 1887 | watchdog.js line 114 timer 1897 |
| 09:24:43.087 | 14752 | Unexplained |
| 09:24:50.133 | 3439 | Unexplained in part. skilllearn/store.js line 64 timer 2853 ended 908 ms earlier |
| 09:25:04.433 | 1565 | memory/world/store.js line 60 timer 2026 |
| 09:25:25.507 | 20574 | Unexplained |
| 09:25:37.258 | 3027 | memory/world/store.js line 60 timer 3294 |
| 09:25:53.649 | 8370 | Unexplained in part. placed.js line 74 timer 6590 ended 2233 ms earlier |
| 09:26:02.027 | 3813 | memory/world/store.js line 60 timer 4088 |
| 09:26:16.029 | 4667 | telemetry/index.js line 353 timer 4922 |
| 09:26:22.511 | 1906 | physicsTick 2277 including nav/stuck.js line 58 handler 2274 |
| 09:26:29.410 | 3291 | physicsTick and nested path_update 3032, 259 ms residual unexplained |
| 09:26:33.959 | 3338 | physicsTick 3484 including path_update 3482 |
| 09:26:39.761 | 3614 | physicsTick 3620 including path_update 3619 |
| 09:26:52.268 | 7462 | physicsTick 7837 including path_update 7835 |
| 09:31:25.028 | 2551 | telemetry/index.js line 353 timer 2589 |
| 09:32:16.388 | 4236 | Unexplained |
| 09:32:23.543 | 3122 | Unexplained |
| 09:32:48.093 | 16517 | memory/world/store.js line 60 timer 16528 |

## Mission, route and receipts

After repeated stone and shelter work, shelter failed underground. Root iron-expedition-mxln2y20 began 09:26:25.512 at (2,56,-3), home (3,64,3), baseline zero. Three preparation failures at 09:26:25.558, 09:27:07.990 and 09:27:38.522 all reported no path back to home level. Three ladders on hand against 50 needed, a deficit of 47. No explicit ladder-shortage failure or mission shaft entry. The root closed failed after three consecutive failures, 42.913 s charged, three runs, two displacements, zero holds or interrupts. No additional iron root. No loaded return, checked home smelt, matching raw loss and ingot gain, counter increase or later conversion. At minute 15 the last poll at 09:34:37.780 still showed failed 0/16 and server t=899 showed Y47 with no iron.

Outside the mission, home succeeded at 09:27:52.771. Checked ladder gains 9, 5, 7, 6, 9, 9 and 3 brought three to 51 by 09:28:35.130. Shaft (8,64,3) reached registered Y48, a rung would not hang at Y47. Construction descent, surface return, then successful documented descents to Y48 and later Y47. Two length stops of 20 blocks each, reported mined counts eight and zero, both iron +0. Failed approaches to the ladder foot and one recorded failed climb at Y48 preceded a surface return by t=819.6 without iron. Last iron step unfinished north of the shaft near (8.5,47,-13.6). Six iron starts, three failures, two successes, one missing outcome. No saved search view or access rows, no verified revisit, distinct views and novelty unavailable.

The unchanged judge credited raw iron via mining stats (four iron ore mined). No raw pickup in server stats or sampled raw iron or ingots. The exposed-ore gather reported four but checked gain was zero at 09:31:19.494. Surface return after sampled iron therefore failed despite actual surface travel. Minimum Y47, zero deaths and standing pillars, minimum observed health 20, still 55 s, free-still zero. Server stats show 51 ladders crafted and 16 used, 44 torches crafted and 14 used. End inventory 35 ladders, 62 torches, 13 coal, 25 oak logs and all 16 bread.

Five flags, weight nine. Surface filler 32, one cannot-harvest, overlapping repeated no-path alerts at eight and 43, one torch-spacing flag. First client journal recorded four torch-spacing violations, final client gate state one, none blocked.

## Cleanup

Runner exited 0 at 09:34:42.864. Observer finished, no stderr. Verified lock absent, neither port listening and no remaining identified run processes. Next scheduled slot still 10:19. Private run iron-shaft-round-trip-20261213-091858 retained locally. No retry, guard override, schedule or user process change, live or held-out access, paid call, deployment, push or PR.
