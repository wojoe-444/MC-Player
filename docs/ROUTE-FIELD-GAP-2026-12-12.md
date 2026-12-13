# Placebo A observation gap, 12 December 2026: what the saved logs show

**The cause is still unproven, but the gap was not the probe's fault and not a server stall.** The walker and the runner were both held at the same time. The server thread was not held for 2 s or more during the gap. The saved data cannot split the runner's share between a late timer, a held event loop and a slow RCON answer, because nothing recorded those separately. This change adds that record for future runs. It changes no travel module, scoring, deadline, sampling cadence or the 3 s gate, and it fills no samples in.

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

### 2. The server thread was held for less than 2 s during the gap (good evidence, one recalled constant)

- Vanilla warns `Can't keep up` once the tick loop is more than about 2 s behind. At most one warning is logged per 15 s, and the first warning of a session is not suppressed. These constants are recalled from the server code and were not checked against the 1.21.6 jar. The same bed logged a 2.6 s warning at training's join, so the threshold here is no higher than 2.6 s.
- Placebo A logged no warning before 22:43:03. RCON commands run on the server thread, so a server-thread stall long enough to explain the gap would also have produced a warning.
- At least about 1.8 s of the 3.79 s extra time therefore happened outside the server thread. A JVM-wide pause would also stop the server thread, which leaves the runner process, the RCON socket path or host scheduling.
- A host-wide freeze of every process for 2 s or more is ruled out for the same reason. Whatever held the two Node processes spared Java's server thread, or touched it for less than 2 s.

### 3. The 14.8 s server lag came after the probe, not during the gap (demonstrated by timing)

- The implied hold began between 22:42:48.2 and 22:42:49.2. That is within about a second after the last sample. The server answered RCON at its usual pace from 22:42:30.7 until then.
- It came right after the shutdown `save-all flush` lines, which suggests that flush save held the server thread for about 15 s. The same sequence took under a second in the three earlier probes. The shutdown commands have no timestamps, so this is not proven.
- The overlap suggests slow disk I/O on the host from about 22:42:22 to 22:43:03, but it does not prove it.

### 4. Ruled out and not ruled out

- **Ruled out:** a server stall of 2 s or more. Also ruled out: the probe's own route logic. The walker dispatched the right vertices, and the stall shows as a replay, not a detour.
- **Ruled out: the 30 s process guard as the trigger.** It already runs its synchronous PowerShell query in a worker thread. Its 0.41 to 0.45 s duration was measured in the detour timeout study. The two holds were 17.6 s apart, so both cannot match a 30 s period.
- **Not ruled out: host contention that held both Node processes at once.** Synchronous file writes are the most economical candidate. The runner appends to two files on every sample. The walker's travel store and evidence writer also write synchronously. CPU scheduling is another candidate. The slow flush right afterwards fits this.
- **Not ruled out: synchronous work inside the walker** at vertex 37. The run's code at `192ad43` predates the walker stall watch, so `walker.log` has no stall lines.
- **Unknown:** how the runner's roughly 3.8 s split between a late sleep timer, a held event loop and a slow RCON answer. Nothing recorded it.

## What changed

- `tools/offline/lib/sample-timing.js` records one row per detour position sample in `timing.jsonl`, next to `trace.jsonl`. Each row splits the interval on the trace clock into the steps listed under Sample clock. It also records the event loop's longest delay, process CPU time and a wall-clock stamp. Rows stay in memory, capped at 1500, and are written once after play. The session's cleanup writes them even after a failure, so sampling gets no new file I/O. Missing parts stay `null`, never zero.
- `tools/offline/lib/experience-route.js` marks those points in the detour sampling loop. Commands, their order, the 450 ms sleep, the trace, deadlines and every check are unchanged.
- `tools/offline/route-field-timing.js` is a read-only report for one or more arm directories. For each long interval, it lines up the runner's split when it was recorded. It also lines up the walker's movement across and after the gap, timestamped `[loop-stall]` lines from `walker.log`, and server `Can't keep up` warnings with their implied hold windows. It prints times and distances, not positions. On this run it reproduces the timeline above and reports the runner split as not recorded.
- Tests, serial: `test/offline.sample-timing.test.js` covers the split with a fake clock, the row cap and the write-once flush. It also catches a real 300 ms event-loop hold and checks that the report separates a late RCON answer, a held runner loop and an unrecorded split without printing positions. A new case in `test/offline.experience-route.test.js` runs a detour session with a stub server. A deliberately late RCON answer shows up in `rttMs`, each row sums to its interval, and the trace file is unchanged.

The server's own lag is still visible only through its 2 s warning. Measuring it per sample would need extra RCON commands, which would change the frozen command sequence. A late `rttMs` without a long `loopMaxMs` and without a server warning therefore points to a server-thread hold under 2 s or the RCON path, and the report says so instead of choosing between them.

## Next time it happens

Run `node tools/offline/route-field-timing.js <workspace>/<arm>`. The row for the late sample settles the question this run left open:

- A long `loopMaxMs` with little CPU, together with a walker `[loop-stall]` line with low share, means a host hold on both processes. Look at disk and scheduling.
- A long `loopMaxMs` with high CPU means synchronous runner work. Profile the runner.
- A long `rttMs` with a short `loopMaxMs` means the answer itself was late. Check the server warning.
- A late `timerLateMs` alone means the runner's process was scheduled late.

This run stays incomplete. The gap is not evidence against the guided route or the travel network.

## Transferable lessons

- **General:** stamp each part of an observation interval, not only its end. A single relative timestamp hides whether the observer, the channel or the observed system was late. The decomposition must use the same clock as the gate it explains.
- **General:** keep the diagnostic record out of the path it measures. Collect rows in memory, cap them and write once from the cleanup path. Otherwise the diagnostic adds the very blocking I/O it is meant to find.
- **General:** a peer's overload warning has a threshold. The absence of a warning bounds that peer's stall, so use the bound explicitly instead of treating silence as zero.
- **General:** when two clients stall together and the server does not, first suspect something on the host they share, before either program's logic.
