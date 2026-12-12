# Guided detour field report, 12 December 2026

**Interrupted during north-narrow pilot 2. Bed released.** One development invocation produced one accepted pilot, one partial pilot, zero training checkpoints and zero matched pairs out of three planned. No course produced a comparison. Both summary flags were false because data were missing.

## Run and scope

Ran the [preregistered series](DETOUR-SERIES.md) once from clean commit `3d63783b51135e5ef4a98c86dc5961e58cd55be3` using `node tools/offline/detour-series.js --run-development` with `NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules`. The staging dry run succeeded. The six-file test command overlapped play and finished with 75 passes, zero failures and zero skips. Its contribution to machine load is unknown. Times below are local to the host (EST).

The dedicated offline walker received only B on two fresh flat 1.21.6 worlds with seed 453011. No survey ran. The design reserves six guided goals and the reverse trip for training. Probes would receive only B, with handback before terrain escalation. Retention combines obstacle history and route knowledge. Even a successful revisit would test reuse after guidance, not autonomous discovery. The sealed control would measure stale travel separately and could not establish correction.

## Observations

| North-narrow pilot | Plain attempt | Hits | Last RCON sample (s) | End x, y, z | Samples | Max gap (s) | Harness disposition |
| --- | --- | --- | ---: | --- | ---: | ---: | --- |
| 1 | stuck | 0 to 1 | 62.041 | -26.783, 64, -5.782 | 62 | 12.829 | qualified, result saved |
| 2 | timeout | 0 to 1 | 71.080 | -30.330, 64, -4.498 | 82 | 27.810 | interrupted before result or qualification |

Neither trace recorded arrival, memory use or a follower dispatch. Pilot 2 settled at 70.622 s. The pilot gate checks for a sample during play. The stricter paired comparison would reject gaps over three seconds. Pilot 1 had four such gaps and pilot 2 had one. These are diagnostic observations only.

North-narrow never reached training. South-wide and sealed-west never started. There are zero of two revisit pairs and zero of one sealed pair available. Retained and reset distances, elapsed times, differences, capped scores, verified reuse and stale cost are all unavailable. Pilot misses cannot stand in for paired arms or be scored as 480-second misses.

## Shutdown diagnosis and cleanup

Pilot 1 logged 7.055 s of server lag on join and later stopped cleanly. Pilot 2 began flushing at approximately 18:25:48, logged 3.731 s of lag and began stopping at 18:25:52. Its last server line at 18:26:03 reports all dimensions saved. Unlike pilot 1, it has no final RCON listener stop line. The runner exited 1 at [the clean-exit assertion](../tools/offline/lib/experience-route.js#L286) with `null !== 0`, before writing the second result. The gameplay timeout and the fatal shutdown assertion were separate events.

[Server stop](../tools/bench/lib/server.js#L60) requests a flush and stop, waits up to 40 half-second intervals and can force termination. Session disposal also kills a still-running child. A null exit code is consistent with signal termination. The signal and exact trigger were not logged. A save message alone cannot certify clean exit. The synchronous process guard can delay sampling, but these logs cannot attribute the gaps to it. No guard override, reroll, substitution or judge change was made.

Normal bed locking, preflight and live-game monitoring remained enabled. Listener snapshots for both Java processes showed only 127.0.0.1 ports 25630 and 25631. No viewer or live bot was launched. After exit, the lock was absent, neither port was listening, both server PIDs (32328 and 12492) and runner PID 8360 were gone, no runner children remained and both bot dependency links were absent.

## Local evidence

Under `C:\Users\walte\.mc-player-offline` the console transcript is `detour-3d63783-20261212.log`. Workspace `route-dev-fYcgCp` retains the course, both pilot directories with traces and server logs, and `reset-1/result.json`. The final printed JSON was extracted verbatim by line into `series-final.json` alongside `SHA256SUMS.txt` for the principal evidence files. All three entries read `interrupted or not run`. No second result, training directory or experiment exists.
