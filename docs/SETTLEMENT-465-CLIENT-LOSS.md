# Settlement 465 segment 2: why the clients were lost 20 times

Forensic follow-up to the [resume report](SETTLEMENT-465-RESUME.md) (commit 131c3f0, branch t3/resume-settlement-campaign), written 2026-12-12 (Eastern). The question: why did the 145-minute settlement segment record 20 server "Timed out" disconnects (Ozo 11, Smeo 9) on top of the one requested restart?

The strongest evidence points to delayed client processing. The server showed no preceding tick loss in 19 of 20 timeout windows. The bed sampling loop also lagged before 16 timeouts. Shared host load and synchronous bot startup are plausible contributors. This run lacks the client timing logs and host measurements needed to distinguish them.

## Scope and method

I read only `git show 131c3f0:docs/SETTLEMENT-465-RESUME.md` and the saved run `~/.mc-player-offline/runs/settlement-v1-20261212-232907`: `server.log`, `result.json`, `players/{ozo,smeo}/{join-tail.log,samples.jsonl,flags.jsonl}` and `board/board.jsonl`. I also read the code at the pinned bot commit `b44e1c39e` and the harness. All reads were read-only. I ran no server, bot, paid call or live data. Nothing in the run folder changed. This document carries derived numbers only, no log excerpts.

To reproduce every number below:

```
node tools/offline/client-loss.js ~/.mc-player-offline/runs/settlement-v1-20261212-232907          # table + summary
node tools/offline/client-loss.js <run folder> --json                                               # same, machine-readable
```

The tool (`tools/offline/lib/client-loss.js`, tested in `test/offline.client-loss.test.js`) works on any saved two-player run. It anchors the server log's local clock on the run clock: UTC-5 here, so 18:29 server time is 23:29 UTC.

## How a client is lost (the keep-alive path)

1. Server, vanilla 1.21.6: every 15 s the server thread sends a keep-alive. If the previous one is still unanswered 15 s later, it disconnects the client with "Timed out". The client's answer is consumed on the network thread. I believe that from the decompiled vanilla source, but did not re-verify it in this run. Even if the answer were consumed on the server thread instead, the conclusion holds, because the server thread was ticking before 19 of the 20 timeouts.
2. Client: mineflayer/minecraft-protocol answers the keep-alive from JavaScript, so the bot's single event loop must run. A loop blocked for B seconds misses one with probability (B−15)/15 for 15 < B < 30 s, and always misses one for B ≥ 30 s. The bed's preload sets the client's own read timeout to 120 s, so the client never gives up first. Every timeout here was raised by the server.
3. Recovery: `join.js` exits 0.5 s after `end`, and `run.js` starts a new `join.js` 3 s later (6 s after a life under about 60 s). The new process logs in, `require`s the brain synchronously 4 s after spawn and writes a board hello. That makes 13 Ozo and 10 Smeo client processes, the count the resume report reconciled.

## Per-timeout evidence

Derived numbers. *noticed*: the client process exited this many seconds after the server's "lost connection" line (±0.5 s; includes the 0.5 s exit delay). *late timer*: the 6 s STATUS timer fired after the socket closed. *startup*: seconds from spawning the replacement to its login (±1 s). *overload after*: the next "Can't keep up" within 30 s, and the stall length it reported. The pre-timeout window is the 35 s before the line. *tick loss* counts ticks the server skipped. *bed stall* is the longest extra time of a bed sampling loop that ran long while the server ticked and the bed's own process guard was not due.

| UTC | player | life s | noticed s | late timer | startup s | overload after | pre tick loss | pre bed stall s |
| --- | --- | ---: | ---: | :---: | ---: | --- | ---: | ---: |
| 23:36:12 | Ozo | 406 | 26.3 | | 53.5 | +17 s, 17.8 s | 1 | 11.2 |
| 23:36:59 | Smeo | 453 | 26.3 | | 1.5 | +20 s, 19.6 s | 0 | 19.3 |
| 23:40:51 | Ozo | 196 | 8.5 | | 3.5 | +2 s, 2.4 s | 1 | 0 |
| 23:56:23 | Ozo | 915 | 5.5 | | 25.8 | +3 s, 2.9 s | 1 | 6.7 |
| 23:57:25 | Ozo | **30** | 43.2 | yes | 2.4 | +7 s, 7.1 s | 2 | 5.7 |
| 00:04:44 | Ozo | 390 | 10.6 | | 0.3 | +3 s, 3.0 s | 2 | 9.0 |
| 00:05:29 | Ozo | **31** | 5.7 | | 0.8 | +3 s, 3.2 s | 1 | 4.8 |
| 00:06:39 | Smeo | 1743 | 9.5 | | 12.8 | +3 s, 3.5 s | 1 | 3.2 |
| 00:09:14 | Smeo | 135 | 5.2 | | 15.5 | +3 s, 2.4 s | 2 | 3.4 |
| 00:54:19 | Ozo | 1204 | 19.0 | | 31.9 | +9 s, 8.8 s | 1 | 12.7 |
| 00:55:04 | Smeo | 2726 | 3.5 | | 2.8 | +6 s, 6.0 s | 0 | 29.3 |
| 00:55:58 | Smeo | **45** | 2.2 | | 0.8 | none | 1 | 0 |
| 01:01:41 | Smeo | 334 | 12.2 | | 11.1 | +5 s, 5.2 s | **162** | 10.2 |
| 01:02:37 | Smeo | **30** | 1.9 | yes | 19.3 | +27 s, 5.8 s | 1 | 0 |
| 01:05:50 | Smeo | 166 | 4.7 | | 1.2 | +2 s, 2.8 s | 1 | 12.6 |
| 01:08:20 | Ozo | 787 | 4.1 | | 11.8 | +4 s, 3.9 s | 1 | 7.4 |
| 01:09:09 | Ozo | **30** | 9.2 | yes | 0.7 | +4 s, 3.9 s | 1 | 6.1 |
| 01:10:48 | Smeo | 273 | 1.8 | | 0.0 | none | 1 | 0 |
| 01:38:59 | Ozo | 1766 | 22.3 | | 8.0 | +4 s, 3.5 s | 0 | 3.1 |
| 01:43:30 | Ozo | 240 | 19.0 | | 7.2 | none | 2 | 3.9 |

Read the *late timer* and *startup* columns across rows. Startup belongs to the replacement, so its slow value shows on the row before. The three late-timer lives were started by spawns that took 25.8, 19.3 and 11.8 s to log in. The requested restart at 00:34:05 (a healthy client) had no bed stall before it and no overload after it.

Timeouts came in four clusters: 23:36–23:41 (3), 23:56–00:10 (6), 00:54–01:11 (9) and 01:38–01:44 (2). None fell in 00:10–00:54 or after 01:44. Lost time from timeout to rejoin was 375 s for Ozo and 182 s for Smeo.

## Hypotheses, with the evidence for and against

| Hypothesis | Verdict | Evidence |
| --- | --- | --- |
| **A. The server stalled and dropped healthy clients** | Rejected as the cause | Server tick loss over 40 ticks in the 35 s before a timeout: 1 of 20 (01:01:41), against a 7.7% base rate at random moments (P(≤1 of 20) ≈ 0.54, i.e. chance level). The "Can't keep up" lags are mostly 2–9 s, too short to cover a 15 s keep-alive window, and they begin *at* the timeout line, not before it. |
| **B. The client stopped running its event loop** | Proven as the proximate cause | Late close notice in 14 of 20 (over 5 s, up to 43 s). Five timeouts at 30–45 s of life (first keep-alive unanswered). Three late 6 s timers prove ≥24 s blocks. |
| **C. Host-wide starvation of Node processes** | Leading explanation for B, source unknown | The bed's sampling loop is a third Node process with no game logic. It overran by more than 3 s while the server ticked, outside its guard, before 16 of 20 timeouts against 45.5% of random moments. That is P ≈ 0.002 if the timeouts were independent, but they are not: at the four-cluster level it is 4 of 4, P ≈ 0.04. Over 15-minute bins, bed-stall seconds and timeout counts rank-correlate at 0.85 (n = 10). Replacement clients took 11 to 53.5 s to log in after 8 of the 20 timeouts, 7 to 8 s after two more, and 0 to 3.5 s after the other 10. The machine has 16 logical CPUs and 31 GB RAM. Nothing in the run records host CPU, memory or disk, so the source is not identified. |
| **D. The bot's own synchronous work** | Proven contributor at startup, unmeasured mid-life | `join.js` `require`s the brain synchronously 4 s after spawn, after the connection exists. Measured today at HEAD on this host, the brain module graph alone took 7.0 s cold and 0.8 s warm in a fresh process, before any module starts. Under C, that easily exceeds 15 s. That fits the five short lives and the three late timers. Other synchronous blockers in the pinned code could act mid-life but are not evidenced in this run: the board lock spins with `Atomics.wait` for up to 8 s per acquire (`brain/board/store.js`), the memory store runs `git` via `execFileSync` with an 8 s timeout per call (`brain/memory/store.js`), and runlog runs `git` at load (3 s timeouts). |
| **E. The two bots are coupled (shared board lock, chat)** | Possible, weak | Cross-bot timeout pairs within 120 s: 6 observed against 2.73 if independent (P ≈ 0.06). Within 60 s: 2 against 1.36. Host load (C) predicts the same clustering, so this does not separate C from E. |
| **F. The server's stall after a timeout** | Consequence, mechanism unknown | 17 of 32 overloads (prob. of ≥17 against 2.2 expected ≈ 2e-10) fall 2–27 s after a timeout. The stall begins about when the disconnect is logged. Candidates are closing or flushing to a client that is not reading, saving the departing player, or the same host disturbance reaching the JVM later. Separately, most of the remaining 15 overloads sit at multiples of about 5 min, like autosaves (not verified). None of this caused a timeout. |
| **G. Network** | No evidence | Everything was on loopback. No socket errors other than the resets that follow a server-side close. |

## Evidence I did not use, and why

- **Telemetry excerpts in `flags.jsonl`.** 32 of 43 idle-flag excerpts in segment 2 show 7–33 s gaps in the client's 4 Hz sampler. One 33 s gap (23:47:51–23:48:24 UTC) had the server ticking normally and no timeout. A blocked event loop that long would have missed a keep-alive, so these gaps are not purely event-loop stalls (the sampler may also pause when telemetry is stopped). I treat them as inconclusive.
- **The bot's lag log.** The brain's `lag` module (enabled; it is not in `BRAIN_DISABLE`) logs every event-loop stall over 1.5 s with the running task and step. It also logs any bot event handler or timer callback that ran longer than about 1 s and where it was created. That is exactly the evidence needed. It writes to each bot folder's `idle.log`. The bed deletes the bot folders after a two-player run and keeps only `join-tail.log`, so this run lost it. I did not look in checkpoint 2 (outside my scope). `idle.log` sits outside `brain/state`, so it is probably not there either.
- **The isolation monitors** the resume session ran alongside (1,414 + 992 samples, from the resume report) and other work on the shared machine are plausible load sources. The run holds no data about them.

## What the timing supports

The server recorded 20 timeouts. Three clients printed a six-second startup message after disconnecting. Five disconnected early enough to be consistent with a missed first keep-alive. The client logs contain no packet trace that would establish exactly when replies stopped. A delay in observing a closed socket can also include teardown time.

The bed sampling loop ran late in 16 of the preceding windows. Its own synchronous process guard and a busy host can both delay sampling. The server also reported overload after many disconnects. Timing alone cannot establish the cause or exclude network, server or client contributions.

## Evidence for the next run

The runner now extracts up to 512 recent timing records per player from the last 4 MiB of idle.log into result.json under clientLag. It records recognized event-loop stalls, slow handlers and timers, omitting chat, raw log text and absolute paths. A null value indicates unavailable evidence. A truncated flag identifies incomplete reads or records dropped by the limits. An empty list cannot establish that the detector was running.

Run the diagnostic with --json to see timing intervals overlapping the 15 seconds before each disconnect, allowing one second of timestamp uncertainty. A stall can finish after the disconnect. These are associations. A process that dies while blocked might never write its final measurement.

Compare these intervals with an independent host scheduling sample before changing startup. If slow initialization recurs, test loading dependencies before connection under matched conditions. Keep the existing timeout and restart limits. A full explanation of a failed run still leaves the failure in the record.

### Synchronous client startup

For future runs with the instrumented bot and offline preload, look for `kind: "startup"` in each disconnect's `clientLag.rows` with `--json`. Each row gives the client PID, UTC end time in epoch milliseconds (`at`), monotonic duration (`ms`), phase and status. When the supervisor tail identifies the life, the report excludes startup rows from other PIDs and rows ending before that life began. Otherwise it can only match by time. The table's `next_startup_s` still measures the replacement's time to login.

The four consecutive phases begin inside the existing four-second callback. `require` loads the brain, `setup` prepares it through safehand startup, `register` runs loadModules, and `start` covers module starts through the return from attach. A phase is marked `failed` if an exception escapes to the loader. Individual module errors handled internally can still yield `ok`. The preload appends one batch after return or throw. Termination while blocked can lose the whole batch. The same byte and record limits apply to all lag rows.

The synthetic startup test advances the clock by 23 seconds during registration and checks overlap across a disconnect, restart filtering, throws in all four phases and failed writes. It cannot establish the cause of the five historical early timeouts. Elapsed time includes host scheduling delays and synchronous I/O, and excludes asynchronous completion.

### Independent scheduling samples

For a future campaign run, add `--host-canary` to record an independent worker's one-second wall-clock samples. The JSON diagnostic reports `host.maxGapMs` for intervals overlapping the 30 seconds before each disconnect, including the full gap that spans it, and `host.minFreeMiB` for samples taken inside that window. Missing coverage, invalid timing or an absent file yields null. The earlier `pre.canaryS` is a bed loop estimate, shown as `bed_proxy_s` in the text report. Its units and sampling differ. The worker shares the runner process and disk. Wall clock adjustments and file writes can also stretch gaps, so these measurements alone cannot establish CPU starvation.
