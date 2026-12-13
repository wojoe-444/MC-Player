# South-wide training timeout, 12 December 2026: what the saved logs show

**The cause of the disconnect is still unproven. The physicsTick warning is not a leak and the socket error was a consequence of the disconnect, not its cause.** No code defect was proven, so nothing in route matching, scoring, guards, timeouts or historical data changed. The change only adds bounded, timestamped stall lines to `walker.log` so the next occurrence can be attributed.

Sources, all read-only: the field report at commit `a03b595` (`docs/DETOUR-FIELD-2026-12-12-50f7554.md`), `~/.mc-player-offline/route-dev-xxr16F/{training,reset-1,reset-2}/{walker.log,trace.jsonl,server/server.log}`, and the north `route-dev-qLBNJe` logs plus four older `route-dev-*` walker logs for comparison. No game server, field run or live bot was started.

## Timeline

Trace times are seconds from gameplay start. The wall-clock column anchors trace time with the walker's own `Date.now()` stamp on the first no-path obstacle (`first: 1797132189229`, recorded with `settled` at 2.86 s). Treat it as accurate to about half a second.

| Trace s | Wall (EST) | Source | What happened |
| ---: | --- | --- | --- |
| 42.59 | 22:23:49 | trace | Survey point (-190, 45) reached and acknowledged |
| 49.85 | 22:23:56 | trace | Last sample before an 11.94 s sampling gap, x = -149.7 |
| 61.79 | 22:24:08 | trace | Sampling resumes, x = -141.9 (7.8 blocks in 11.9 s) |
| 61.79–66.35 | 22:24:08–13 | trace | 82 blocks in 4.56 s (about 18 blocks/s), then normal speed again |
| 87.06 | 22:24:33 | trace | Training `done`, at B |
| 88.92 | 22:24:35 | trace | Last sample, return walk under way at (27.7, 2.3) |
| | 22:24:51 | server.log | `OzoOffline lost connection: Timed out` |
| | 22:24:52 | server.log | `left the game` |
| | 22:24:58 | server.log | `Can't keep up! … Running 7363ms or 147 ticks behind` |
| | 22:24:59 | server.log | Runner's failure cleanup stops the server (`detour walker exited`) |

## Findings

### 1. The physicsTick warning is the standing listener set, not a leak (demonstrated)

- `MaxListenersExceededWarning … 11 physicsTick listeners` appears exactly once in **all 12** saved walker logs. That includes the two south pilots that qualified and the north sessions that completed cleanly.
- A synthetic serial test reproduces the walker's wiring: the frozen `Navigator`, the travel recorder and forbidden escalation on the real pathfinder over the simulated world (`test/offline.walker-stall.test.js`). The count goes from 1 (pathfinder) to **11 standing** after `nav.attach()` and travel `start()`. That matches the warning text exactly, and Node warns at the 11th listener.
- It stays at 11 after each of nine walks: three failed no-path encounters through `detour.attempt`, three survey legs and three returns. `stop()` and `detach()` bring it back to 1.
- Injecting a one-listener-per-`goto` leak makes that test fail, so the test would catch a real leak.

### 2. The socket error followed the disconnect (lifecycle traced)

- The server logged `Timed out`, which is a disconnect the server starts. A client-side abort would show as `Disconnected` or a connection reset.
- The walker then failed to write to the closed socket (`write ECONNABORTED`, Windows). The bot emitted `error` and the walker's `fail` exited with code 1 before `end` fired. The runner's sampling loop saw the exit code and threw `detour walker exited`.
- **The doubled stack is one error, not two.** mineflayer's loader adds its own `bot.on('error', err => console.log(err))` (`logErrors` defaults to on) before the walker's `fail` runs `console.error(e)`. Both write to `walker.log`. This was reproduced with real mineflayer against a loopback socket that resets the connection: one `error` produced two prints and the process exited before `end`. The reproduction produced `ECONNRESET`. The field's `ECONNABORTED` write variant was not reproduced.

### 3. Both Node processes stalled while the server kept running (strong evidence, cause unknown)

- **The survey gap was a walker stall replayed afterwards.** In the 11.9 s gap the server-side position moved only 7.8 blocks. It then advanced about 18 blocks/s for 4.56 s, roughly 3.3× walking speed. mineflayer 4.39.0 catches up missed physics at up to 4 ticks per timer callback (`PHYSICS_CATCHUP_TICKS`). On Windows a 50 ms interval fires about every 62.5 ms, which gives about 3.2×. Over the whole 16.5 s window the bot covered 90 blocks, which is normal walking pace. So its physics was held for about 10 s and then replayed.
- **The runner stalled at the same time.** It got no RCON answer for 11.9 s, yet the server logged no lag. Vanilla warns after a 2 s stall, and this would have been the session's first warning. RCON commands run on the server thread, so a responsive server leaves the runner's own event loop as the likely place it was held.
- **The fatal window looks the same.** The runner's last sample was 22:24:35 and nothing followed. The server timed the client out at 22:24:51. Under vanilla's 15 s keep-alive rule (recalled from the server code, not checked here) that means the walker did not answer for at least about 15 s. The server itself then lagged 7.36 s right after removing the player, when it saves player data on the server thread.
- **Ruled out as the runner's stall:** the 30 s process guard. `experience-guard.js` already runs the synchronous PowerShell query in a worker thread, and it took 0.41–0.45 s per call on this machine. Also ruled out: the listener count (finding 1), and a pending `ack` wait (none was outstanding when the return began).
- **Not ruled out:**
  - Host contention holding both Node processes at once (disk or CPU scheduling on this shared machine). The server's 7 s lag at the moment it wrote player data fits this, but it is not proof.
  - CPU-bound work inside the walker. mineflayer's catch-up cap bounds the pathfinder (40 ms per tick, 4 ticks per callback) to well under a second per callback, but other synchronous Navigator or travel work was not measured.

The saved evidence cannot separate these. `walker.log` has no timestamps and the trace clock is relative, as the field report already said.

## What changed

- `tools/offline/lib/loop-stall.js`: a 250 ms timer that writes `[loop-stall] <ISO time> late=…s cpu=…s share=…` whenever the walker's event loop runs at least 2 s late. It writes at most 20 stall lines, plus an opening anchor line and a timestamped `fatal:` line. The share measures CPU time across all threads divided by elapsed time. It can exceed 1. A high value suggests profiling the process, while a low value is consistent with waiting or scheduling delays. Convert UTC timestamps to the server log time zone before comparing them.
- `tools/offline/lib/experience-walker.js`: starts the watch and notes the fatal error's time before exiting. Behaviour, IPC events, `ready` fields and exit codes are unchanged.
- `test/offline.walker-stall.test.js` (2.3 s, serial):
  - unit checks of the watch with a fake clock and CPU counter, covering the cap and fatal notes
  - a real 400 ms synchronous block detected
  - the listener test from finding 1

Related suites still pass: `offline.experience-route`, `offline.detour`, `offline.detour-comparison` and `travel.module`.

## Next time it happens

Read `walker.log` alongside `server.log`. If a `late=` line with a low share lands where the runner's samples stop and the server reports no lag, investigate host contention and blocking I/O, including waits inside the walker. If the share is high, profile the walker at that moment. Either way the 12 December disconnect stays unattributed. Do not count it against route learning or the travel network.

## Transferable lessons

- **General:** a fixed-threshold leak warning, such as Node's 11th listener, fires on a large *standing* set as readily as on a leak. Before treating it as a leak, check whether the count grows with work: compare across repeated actions and look for the same warning in successful runs.
- **General:** a client library's catch-up loop leaves a signature. Motion replayed faster than real time right after a gap shows the client stalled, rather than the server or the observer.
- **General:** when two processes log the same failure, check whether a library prints errors itself before counting events.
- **General:** a child process's log needs wall-clock stamps on stalls and on the fatal error. Without them nothing lines it up with the server's disconnect.
