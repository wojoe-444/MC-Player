# Seven relaunches, a 99 s "stall" and a failed process read in the aborted b26803f iron run (research note, 13 December 2026)

Scope: the client relaunches, the 99.202 s client stall and the live guard's process-read failure in the aborted dev-01 run. That run is reported in `docs/OFFLINE-IRON-B26803F-ABORT.md` at commit 8f96f38 on branch `t3/offline-iron-expedition`. Private run ID: `iron-shaft-round-trip-20261213-070012`. The bot and harness were pinned to b26803f. This note compares the run's saved timings with the code changes in #629 (15ae6c5) and #632 (4fa7ad8).

Read-only sources: `result.json` (`clientLag`, `relaunches`, `aborted`), `bot/join.log` (supervisor and connection lines only), the `at` and `n` fields of `hour-observations.jsonl`, and the modification times of three state files. Source was read at b26803f in the run's own checkout. No servers, beds, retries, guard changes, live or held-out data, or paid calls were used. Raw logs stay private. This note quotes only timings, PIDs, end classes and relative source locations.

Reproduce:

```
node tools/offline/relaunch-timeline.js <runs>/iron-shaft-round-trip-20261213-070012
```

All times are UTC.

## Verdict

**Established:**

1. **What ended each life.** In all six lives where the brain loaded, the client's event loop was blocked for 21 to 99 s. Each block ended 0.2 to 2.6 s before the process exited. The first three lives ended with the server's own `disconnect.timeout` kick. Lives 4, 5 and 7 spent 38.7, 79.5 and 51.2 s in synchronous module registration. Vanilla drops a client that blocks for 30 s or more, so these lives could not survive. Life 6 reached `STATE play` but never `LOGIN`, and no brain code ran. Life 8 printed only Node's deprecation warning. `join.log` was last modified 91 s after it spawned, and no connection state appeared before the abort at 07:24:49.
2. **The 99.202 s row is mostly startup, not the iron step.** `brain/lag` sets its baseline when the module is built, at the start of registration. Its 500 ms interval only begins after every module has started. So the first "event loop stalled" row of each life includes registration and start. It also carries the last step saved from the previous life. The 99.2 s row is 79.45 s of registration plus 1.53 s of start, then 18.2 s of blocking after start that nothing attributes. Six of the 48 stall rows include startup this way. Together they make up 234 s of the 604 s of reported stall time. The largest in-play block was 34.6 s.
3. **Many slow callbacks did almost no JavaScript work, so their time cannot be bot CPU.**
   - The 15.8 s timer at `autopilot/index.js:102` (`pollEval`) failed to open a file that does not exist (`ap-cmd.js` is absent), then returned.
   - In the 34.2 s timer at `placed.js:54` (`save`), the 3.8 KB temporary file finished writing about 5.6 s in. That is its modification time, which a rename keeps. The callback then ran another 28.5 s, and the only work left was a rename and rebuilding a small Map.
   - The 17.8 s `runlog` commit timer calls `git` with `execFileSync` and a 3 s timeout.
   - The 10.7 s timer at `skills.js:1126` only starts an asynchronous inventory resync.
   - The world store, behavior-view and skill-learn saves took 1.2 to 6.0 s each. All of these are small synchronous writes.

   Time spent inside these calls was the thread waiting: on a blocked system call, a child process, or host scheduling.
4. **The stalls were shared with another process.** The independent observer polled this run's saved files every 2 s. In 16 of the 21 retained intervals that contain a client block of 10 s or more, it lost at least 8 s. It lost that much in only 4 of the 29 intervals with no client block over 2 s, and its median loss there was 0.1 s. All four of those intervals fell when no brain code was running: server start, a client process starting, the last client failing to connect, and teardown. The largest loss was 50.2 s, between 07:23:04 and 07:24:14, while no brain ran. The guard failed about 35 s after that interval ended.
5. **Registration time varied 14-fold for identical code.** Registration took 5.6, 12.6, 7.4, 38.7, 79.5 and 51.2 s across the six lives. The time from process spawn to brain load also grew: 17.0, 10.8, 16.3, 44.9, 12.0 and 28.8 s. Neither `brain/index.js`, `join.js` nor `brain/lag` changed between lives.

**Not established:**

- **Whether the shared stall was CPU starvation or slow file-system calls.** The observer's poll reads files too, and this harness version had no host or file-system canary.
- **What on the host caused it.** No server sample, server log or Windows event log was read.
- **Whether the 234 s of unattributed stall time was CPU.** That time fell inside autopilot step code during the stone, shelter, light-home and iron steps. `brain/lag` cannot attribute time spent in promise continuations, so this is the only stall time that might be bot computation.
- **Why the guard could not read the process list.** It uses `spawnSync` on `powershell.exe` with a 60 s timeout. A timeout, a nonzero exit and unparsable output all produce the same reason, and none of the detail is saved. The timing is consistent with a timeout, but this is unproven.
- **Why life 6 failed.** The server's side was not saved.

## Life by life

| Life | PID | Spawn to brain (s) | Register (s) | End | Longest block in the last 35 s | Observer loss in the same window |
| ---: | ---: | ---: | ---: | --- | --- | --- |
| 1 | 8884 | 17.0 | 5.6 | server kick (timeout) | stall 21.1 s, light-home, unattributed | 15.7 s |
| 2 | 30920 | 10.8 | 12.6 | server kick (timeout) | `autopilot/watchdog.js:112` timer, 32.8 s (after a 21.7 s unattributed iron stall) | 50.2 s |
| 3 | 43880 | 16.3 | 7.4 | server kick (timeout) | `placed.js:54` save timer, 34.2 s | 28.4 s |
| 4 | 4352 | 44.9 | 38.7 | read reset | registration (stall row 40.4 s) | 11.9 s |
| 5 | 10280 | 12.0 | 79.5 | write aborted | registration, then 18.2 s more (stall row 99.2 s) | 29.9 + 16.1 s |
| 6 | 42948 | none | none | read reset after 35 s, no `LOGIN` | no client rows | none over 8 s |
| 7 | 44084 | 28.8 | 51.2 | read reset | registration plus 8.5 s start (stall row 65.0 s) | 12.0 + 26.4 s |
| 8 | 28192 | none | none | still running at stop, no `STATE login` | none | 50.2 s |

Exit times are the supervisor's start time plus its whole-second "exited after" count, so they are accurate to ±1 s. A requested restart was never involved.

## What #629 and #632 could and could not have changed

Between b26803f and HEAD, `git diff --stat` shows no change to any attributed source. That covers `brain/lag`, `brain/index.js`, `join.js`, `placed.js`, `memory/world/store.js`, `behavior-view.js`, `skilllearn/store.js`, `survival`, `autopilot/watchdog.js`, `autopilot/index.js`, `runlog`, `ledger`, `tools/offline/lib/guard.js` and `client-lag.js`.

| Retained time | Amount | Touched by #629/#632? |
| --- | --- | --- |
| Startup registration and start (lives 4, 5 and 7 ended inside it) | 195 s of registration over six lives | No |
| Timers and handlers in persistence, monitoring and logging code: placed, watchdog, survival, world store, runlog (`git`), `pollEval`, behavior view, skill learn, the ledger handler and the `end` save | about 160 s, including the terminal blocks of lives 2 and 3 | No |
| Pathfinder events `path_update` and `physicsTick` | 1.1 to 5.2 s each, 16.5 s in total, overlapping | Yes. #629 changed movement costs, by 1.6x to 6x in its benches. |
| Unattributed stall time inside steps (stone 48 s, shelter 30 s, light-home 55 s, iron 81 s, mission hold 12 s, others 8 s). Iron includes the 18.2 s after life 5 started. | 234 s | Possibly. These steps use scans, need checks, lighting plans and pathfinding, which the two PRs sped up. The PRs' benchmarks removed single calls of 1.5 to 3.7 s and `need()` totals up to 4.7 s. That matches the 1.5 to 5 s stalls here. It is an order of magnitude short of the 15 to 35 s blocks before the kicks, and those blocks coincided with observer loss. |
| Life 6, life 8 and the guard failure | none | No. No brain code ran. |

So #629/#632 could plausibly have shortened some of the 1.5 to 5 s step stalls. At most one of the seven relaunches (life 1, a light-home stall) ended in code they touched. Running the same trial on HEAD would therefore not tell us whether the relaunches are fixed.

## Recommendation before the next field trial

1. **Smallest diagnostic (harness, no change to play):** let `bed.js baseline` pass the existing `--host-canary --fs-canary` flags, or run the trial as a campaign segment, which already accepts them. #626 (a63f49a) added both canaries after b26803f, and only `campaign run` wires them. They answer the open question, CPU starvation or blocked file calls, with no bot change. `tools/offline/fs-latency.js` returns `unknown` for aborted runs, but the raw canary files can still be compared by hand.
2. **Smallest bot-side diagnostic:** reset the baseline of `brain/lag` in `start()`, and log the first post-start interval separately. Also time each module's `require` apart from its factory call during registration. Without this, the next 60 to 100 s row will again be labelled with a gameplay step. It also leaves open whether registration time is file loading or module setup.
3. **First repair, if item 2 shows `require` dominates:** load the brain modules before connecting, as [SETTLEMENT-465-CLIENT-LOSS.md](SETTLEMENT-465-CLIENT-LOSS.md) already proposed in case slow startup recurred. It has recurred: three of seven exits came during registration of 38 s or more. This repair would stop restarts from compounding on a slow host. It would not help lives 1 to 3, 6 or 8.
4. **For Walter (guard changes are outside this task):** save the failed process read's exit status, signal and elapsed time, and keep the decision fail-closed. Until then, "could not read the process list" cannot separate a host stall from a WMI error.

## Lessons for the hillclimber guides (for the parent to fold in)

- **Transfers to other projects: a stall detector must start measuring when it starts reporting.** This detector set its baseline at construction and started its timer later. Its first row therefore folded startup into a "stall" and labelled it with the step restored from disk. A 99 s startup was reported as an iron-step stall. Label each row with the phase it actually measured.
- **Transfers: a restart is not a reset when the slow part runs after the liveness clock starts.** Registration ran after login, so on a slow host every relaunch missed its keep-alive again (38 to 79 s). Restarts amplified the outage. Warm up before you register with a heartbeat.
- **Transfers: a trivial callback that runs long is a free host probe.** A timer that only fails to open a missing file took 15.8 s. That proves the thread was waiting, not computing, at no extra instrumentation cost. Wrap timers, and read the slow ones by what their bodies do.
- **Minecraft-specific: vanilla's keep-alive turns any synchronous block of 30 s or more into a disconnect.** Count blocks of 30 s or more, not only total stall time, when judging a run's stability.

## Follow-up on the process guard

Future failed process reads include elapsed milliseconds, a bounded error category, exit status and signal in the saved stop reason. Neither command lines nor stderr are included. On Windows the query includes the running Node process, so an empty response or malformed process list now stops the attempt as well. The existing 60-second Windows timeout, sampling interval and live activity checks remain in force.

The original stop reason cannot distinguish a timeout from another failure. The follow-up passed synthetic failure, redaction and classification checks and one read-only Windows process query. No new gameplay was run.
