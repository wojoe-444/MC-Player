# Placebo A observation gap, 12 December 2026: what the saved logs show

**The cause of the gap remains unknown.** The movement pattern suggests the walker paused and caught up. The runner received no samples during the gap. The old trace cannot separate timer delays, synchronous work and RCON latency. The new diagnostic preserves the three-second gate and adds no samples.

Sources, all read-only: the field report at commit `e5d848a` (`docs/ROUTE-FIELD-2026-12-12-192ad43.md`), plus `~/.mc-player-offline/route-field-75m7Ur/{training,contrast-retained,contrast-reset,placebo-a}/{trace.jsonl,walker.log,server/server.log}` and their file times. No server, walker, field run or live game was started.

## Sample clock

The 4.241 s is measured on the runner's clock, not the server's. In `play()` (`tools/offline/lib/experience-route.js`), each sample's `t` is `performance.now()` minus gameplay start, taken when the runner records the RCON answer. One interval therefore covers, in order:

1. the append of the previous sample to `trace.jsonl`
2. the fixed 450 ms sleep
3. the monitor checks
4. the RCON round trip
5. the append of the answer to `commands.jsonl`

The typical interval was 455 ms, so the gap was about 3.79 s too long. The trace has no wall clock. Wall times below use `trace.jsonl`'s last write minus the last sample's `t`. That anchor matches the walker's own `walker.log` write for the first route decision within about 6 ms. The server log has 1 s resolution.

## Timeline (EST)

| Wall | Trace s | Source | What happened |
| --- | ---: | --- | --- |
| 22:41:23 | | server.log | Walker joins. No lag warning at any point before 22:43:03 |
| 22:41:24.02 | 0 | trace | Gameplay start (`tick unfreeze`) |
| 22:42:22.13 | 58.11 | trace | 0.61 s interval. Walker kept normal pace (2.2 blocks) |
| 22:42:26.36 | 62.34 | trace | Last walker message before the gap: dispatch of vertex 37, 11.5 blocks ahead |
| 22:42:26.47 | 62.45 | trace | Sample 137 |
| 22:42:26.5–30.7 | | | **No samples and no walker messages for 4.241 s** |
| 22:42:30.71 | 66.69 | trace | Sample 138. Server position moved 0.56 blocks, against about 23.5 at the median 5.53 blocks/s |
| 22:42:30.7–32.6 | 66.7–68.5 | trace | 29.8 blocks in 1.85 s (about 16 blocks/s, 2.9× normal). Walker settles vertices 37, 38 and 39 at 67.26, 67.99 and 68.66 s. Each is about 11 blocks |
| 22:42:44.11 | 80.09 | trace | Second hold: 1.768 s, 1.1 of about 9.8 blocks, then 6.2 blocks ahead over the next samples |
| 22:42:48.24 | 84.22 | trace | Last sample, at B |
| about 22:42:48.2–22:43:03 | | server.log | Server thread about 14.8 s behind. Warning logged at 22:43:03 after the shutdown save lines. The walker's disconnect was processed only after it |
| 22:43:05 | | files | Placebo A result written, then incomplete marker |

In contrast-retained, the same end sequence ran in under a second: walker stop, `save-all flush` and `stop` all logged at 22:40:51, the second of its last sample. Training (160 s), contrast-retained (83 s) and contrast-reset had no sample interval above 0.49 s. The only other server warning in the run was 2.6 s at training's player join.

## Findings

### 1. The walker was held, then replayed its missed movement (strong evidence)

- During the gap the server saw 0.56 blocks of movement. Afterwards the bot ran at about 3× walking speed until it had made up about 21 blocks. That is the missed distance. mineflayer 4.39.0 replays missed physics at up to four ticks per 50 ms timer callback (`PHYSICS_CATCHUP_TICKS`). That is the signature already seen in [the detour timeout](DETOUR-TIMEOUT-2026-12-12.md).
- The walker's own messages agree with the server samples. Vertex 37 was 11.5 blocks away at 62.34 s and would normally settle near 64.4 s. It settled at 67.26 s, while the server showed the bot still short of it. The next two vertices settled 0.7 s apart instead of about 2 s. So the walker's own clock was behind, not just the server's view of it.
- If the walker had kept moving while the server stalled, the server would most likely have applied the queued moves in one jump when it resumed, since vanilla runs pending packet tasks between ticks (recalled, not checked). Instead it showed about 3× speed over four samples.
- The walker hold was therefore about 3.7 to 4.1 s and covered nearly the whole gap. The 1.77 s gap at 80.09 s shows the same pattern on a smaller scale.

### 2. Server and host timing

The first server lag warning appeared at 22:43:03, after the final sample and the shutdown save lines. The warning reported 14.8 seconds of lag. Subtracting that duration puts the estimated onset near the end of the probe, well after the observation gap. The shutdown commands lack timestamps, so the save's contribution is unknown.

The server log cannot bound its delay during the earlier gap. The training session produced a warning at 2.6 seconds, but that observation does not establish when every warning must appear. The 30-second process guard runs in a worker, and the two disturbances were 17.6 seconds apart. That makes a single periodic trigger unlikely to explain both.

Synchronous writes, CPU contention, walker work and RCON delays remain plausible. The recorded waypoint order was correct. This run predates the walker stall watch.

## What changed

- `tools/offline/lib/sample-timing.js` records one row per detour position sample in `timing.jsonl`, next to `trace.jsonl`. Each row splits the interval on the trace clock into the steps listed under Sample clock. It also records the event loop's longest delay, process CPU time and a wall-clock stamp. Rows stay in memory, capped at 1500, and are written once after play. The session's cleanup writes them even after a failure, so sampling gets no new file I/O. Missing parts stay `null`, never zero.
- `tools/offline/lib/experience-route.js` marks those points in the detour sampling loop. Commands, their order, the 450 ms sleep, the trace, deadlines and every check are unchanged.
- `tools/offline/route-field-timing.js` is a read-only report for one or more arm directories. For each long interval, it lines up the runner's split when it was recorded. It also lines up the walker's movement across and after the gap, timestamped `[loop-stall]` lines from `walker.log`, and server `Can't keep up` warnings with their implied hold windows. It prints times and distances, not positions. On this run it reproduces the timeline above and reports the runner split as not recorded.
- Tests, serial: `test/offline.sample-timing.test.js` covers the split with a fake clock, the row cap and the write-once flush. It also catches a real 300 ms event-loop hold and checks that the report separates a late RCON answer, a held runner loop and an unrecorded split without printing positions. A new case in `test/offline.experience-route.test.js` runs a detour session with a stub server. A deliberately late RCON answer shows up in `rttMs`, each row sums to its interval, and the trace file is unchanged.

Extra server queries would change the frozen command sequence. A slow RCON round trip can include server, socket and runner delays.

## Next time it happens

Run `node tools/offline/route-field-timing.js <workspace>/<arm>`. Compare timer lateness and round-trip time with walker timestamps. Long loop delays with low process CPU suggest checking I/O and scheduling. High process CPU warrants profiling across threads. These observations guide diagnosis without assigning causality.

This run stays incomplete. The gap is not evidence against the guided route or the travel network.

## Transferable lessons

- **General:** stamp each part of an observation interval, not only its end. A single relative timestamp hides whether the observer, the channel or the observed system was late. The decomposition must use the same clock as the gate it explains.
- **General:** keep the diagnostic record out of the path it measures. Collect rows in memory, cap them and write once from the cleanup path. Otherwise the diagnostic adds the very blocking I/O it is meant to find.
- **General:** a peer's overload warning has a threshold. Check the reporting conditions before inferring any timing bound from silence.
- **General:** when two clients stall together and the server does not, first suspect something on the host they share, before either program's logic.
