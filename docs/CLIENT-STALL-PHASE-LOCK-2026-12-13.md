# Simultaneous client stalls with a healthy host canary (research note, 13 December 2026)

Scope: the joint Ozo and Smeo event-loop stalls that [SETTLEMENT-DIAGNOSTIC-2026-12-13.md](SETTLEMENT-DIAGNOSTIC-2026-12-13.md) and [SETTLEMENT-619-VALIDATION.md](SETTLEMENT-619-VALIDATION.md) classed as **ambiguous**. Both runs had worker gaps of about 1 s, and the peer client was stalled at the same time.

The analysis read only saved, already-sanitized fields from two offline runs: `result.json` (`clientLag`, `seconds`), `host-canary.jsonl`, `server-lifecycle.json` (`t0`), and only `t` and `day` from `players/*/samples.jsonl`. These are the 04:53 run (`settlement-v1-20261213-045338`, the inconclusive diagnostic) and the 05:16 run (`settlement-v1-20261213-051625`, the #619 validation). Code was read at the pinned revision `476b4e95`. No live data, servers, beds or paid calls were used. Raw logs stay private. This note quotes only timings, relative source locations and the roster ids.

Reproduce (read-only):

```
node tools/stall-phase-lock.js <runs>/settlement-v1-20261213-045338 <runs>/settlement-v1-20261213-051625 --t0=settlement-v1-20261213-045338:1797137630449
```

The 04:53 run has no `server-lifecycle.json`. I derived its play start (`t0`) from the diagnostic's own stall table: both of its rows give the same value, 1797137630449 ms.

## Verdict

**Established from saved evidence:** the stalls are not two independent local delays. In the 04:53 run, 11 of Ozo's 19 lag rows end within 50 ms of a Smeo row. Circularly shifting Smeo's rows by 723 different offsets gives a mean of 0.03 such matches, and no shift reaches 11. Several pairs end within 0 to 4 ms after blocking for 1.2 to 8.3 s. At the same instants the harness's own main thread was released (to 0.1 s). Meanwhile the server kept 20 ticks per second, and the canary thread in the harness process kept a period of 1 s or less. The common factor is a blocker shared by three processes (two clients and the harness main thread) that the canary and the server tick do not see.

**Not established:** what the blocker is. The best-supported class is a machine-level stall of file open, create, stat or rename calls. The canary is blind to these by design. The specific mechanism (antivirus filter, NTFS metadata or log flush, write-back saturation from another workload, shadow copy) is speculation. Code-level shared locks (board, git) cannot explain the most precise pairs; see below.

## Evidence

### 1. The stalls end together, even when they started apart

The slow-timer rows are timed inside the callback, so their end time is the release time. Stall rows come from a 500 ms interval and lag the release by up to 0.5 s. So the timer-to-timer pairs are the precise ones:

| Run | Play s (end) | Ozo callback, ms | Smeo callback, ms | Δ end | Δ start |
| --- | ---: | --- | --- | ---: | ---: |
| 04:53 | 55.7 | `memory/world/store.js:60` save, 1,225 | same, 1,209 | 1 ms | 15 ms |
| 04:53 | 61.5 | `memory/world/store.js:60` save, 1,787 | same, 1,786 | 1 ms | 0 ms |
| 04:53 | 313.7 | `behavior-view.js:60` write, 1,484 | `survival/index.js:65` scan+save, 1,481 | 4 ms | 1 ms |
| 05:16 | 686.8 | `behavior-view.js:60` write, 8,290 | `behavior-view.js:60` write, 7,591 | **0 ms** | 699 ms |

In each pair, every callback is a small synchronous write to a file owned by that one bot: `writeFileSync` of a temporary file plus `renameSync`. None takes the board lock or runs git. In the 05:16 pair, the two processes entered 0.7 s apart and left on the same millisecond, which is the signature of waiting on one release. CPU contention would make both slow, but they would finish at different times. The 313.7 s pair came after Smeo's restart at about 248 s, so the bots' 5 s timers were no longer in phase. The two callbacks still began within 1 ms, so both loops were apparently held and released together just before that.

### 2. The harness main thread was released at the same moment

The harness loop sleeps 3 s and then samples each player over RCON. It runs the 30 s process guard if that is due, then a synchronous `existsSync` on the stop file and the supervisor tick. Most steps take 3.0 s. Three off-schedule slow steps in the 04:53 run, at 259.2, 291.1 and 323.8 s, are not guard runs. Each ends exactly 3.0 s after a joint client release:

| Joint client release (play s) | + 3.0 s sleep | Next harness sample (play s) |
| ---: | ---: | ---: |
| 259.9 | 262.9 | 262.9 |
| 292.1 | 295.1 | 295.1 |
| 327.6 | 330.6 | 330.6 |

In the 05:16 run, the guard that began at about 682.4 s took about 5.4 s instead of its usual 0.8 to 1.1 s. That guard is a synchronous `powershell.exe` call to `Get-CimInstance` / `Get-NetTCPConnection` (`tools/offline/lib/guard.js`). The joint stall (678.5 to 686.8 s) started 3.9 s before that guard. The guard then needed its normal ~1 s after the release: 686.8 + 1.0 + 3.0 = 690.8, which is the next sample. So the guard was caught by the stall; it did not cause it.

### 3. What stayed healthy in the same windows

- **The host canary** runs as a worker thread inside the same harness process whose main thread was blocked. Its largest gap in either run was 1,018 ms. This excludes a frozen or descheduled harness process, a sleeping machine and a wall-clock jump (all three processes use the same clock). It does not exclude blocked file calls, because the canary opens its file once and then writes through the held handle (`tools/offline/lib/host-canary.js`). It never creates, renames or stats a file.
- **The server** advanced 19.4 to 20.5 ticks per second in every sample step, including those spanning the 6.4 s and 8.3 s stalls. That fits the absence of overload warnings.
- **Free memory** (as Node reports it) stayed between 14,706 and 17,817 MiB (14.4 to 17.4 GiB). During the 8.3 s stall it was nearly flat (changes under 15 MiB/s). In the 04:53 run, 6 of 12 swings of 500 MiB or more fell within 5 s of a joint window, against about 2.3 expected if they were spread at random. These swings include −1.4 GiB at 287 s, 2.8 s before the 289.8 s stall. That is weak, post-hoc evidence of bursty outside load (large write-back is one reading). It is not a finding.

### 4. Other windows compared

- **Single-client stalls are rare and mostly short.** 04:53: Smeo at 40.4 s (1.9 s) and Ozo at 50.5 s (2.1 s, a world-store save). 05:16: Smeo at 676.8 s (1.6 s), Ozo at 699.0 s (1.6 s watchdog timer), and the Ozo 706.1–708.1 / Smeo 708.5–712.1 pair. That pair is adjacent, 0.4 s apart, not overlapping; the 1 s protocol tolerance counted it as "peer active". So every stall of 3 s or more overlapped a peer stall, except Smeo's 3.1 s stall ending at 712.1 s, which began 0.4 s after Ozo's ended.
- **Clusters.** In the 05:16 run nothing passed 1.5 s between startup and 629 s. Both runs have a late cluster after in-game dusk (from about 630 s; both bots announced dark). The 04:53 run also has a cluster at 257 to 327 s, right after Smeo's restart. Night and a fresh peer both add synchronized bot activity, because both bots react to the same server events. That can explain why stalls occur together, but not why they end on the same millisecond.
- **Guard phase (post hoc, not a finding).** Ozo's onsets in joint stalls in both runs bunch at 7.9 to 9.5 s after a guard start (5 episodes: 04:53 at 257.7, 289.8, 321.2 and 632–634 s; 05:16 at 629.1 s). Another 4 bunch at 23.4 to 24.4 s after (04:53 at 54.5 and 84.9 s, and about 710 s; 05:16 at about 706 s). Chance would give under 1 episode per 1.5 s window. I chose those windows after seeing the data, so this is a hypothesis to test on new runs, not evidence.

## Shared synchronous code reviewed (pin `476b4e95`)

| Candidate | Could it couple two clients? | Fits the precise pairs? |
| --- | --- | --- |
| Board append lock (`brain/board/store.js`): `O_EXCL` lock file, synchronous `Atomics.wait` spin for up to 8,000 ms, and `fsyncSync` while holding the lock | Yes. A waiter spinning on a slow-fsync holder would be released within about 8 ms of it. | No. The behavior-view, world-store and survival callbacks never take this lock, and the harness takes no board lock. It may *amplify* a shared I/O stall, and its 8 s cap is close to the 8.05 s stall, so it is worth instrumenting. |
| Schematic agent lock (`brain/schematic/agentstore.js`): directory lock, synchronous spin up to 5 s | Same shape as the board lock | No, for the same reason |
| Git (`brain/memory/store.js` `execFileSync('git', …, timeout 8000)`; `brain/runlog` at startup) | Only if both run git in one repository at once, and git's `index.lock` fails fast rather than waiting | No callback in the attributed rows runs git |
| The harness guard (`spawnSync powershell.exe` every ~31 s) | Blocks only the harness main thread directly | It was a victim in the 05:16 run. Any indirect effect (WMI, AMSI or antivirus work after it) is speculation; see the phase test below. |
| Both bots' brains started within about 40 ms of each other from the same code, so their 1 s and 5 s timers run in phase | Explains co-*occurrence* before a restart | It does not explain co-ending after Smeo's restart, nor the harness release |

## Hypotheses, ranked

1. **H1: machine-level stall of file metadata calls** (open, create, rename, stat) lasting 1.2 to 8.3 s. It would affect every thread making such calls: both clients' periodic saves, the harness loop's `existsSync` on the stop file, and PowerShell's startup. It would not touch the canary's held-open handle or the server tick. *It fits everything above.* The cause inside the OS is unknown. Candidates are an antivirus filter scan queue, an NTFS log or metadata flush under write-back pressure from another workload on this shared machine (preflight saw seven other Node processes and about 40% CPU), and a volume shadow copy freeze. Each is speculation.
2. **H2: an external periodic trigger tied to the harness guard.** This rests only on the post-hoc phase clustering. It is compatible with H1 (it would be the trigger of the stall).
3. **H3: code-level lock coupling (board).** It cannot produce the behavior-view, world-store, survival or harness releases, so it can be at most an amplifier.

Ruled out by the saved evidence: whole-machine or harness-process freeze, clock jump, server overload, memory exhaustion, and independent local delays.

## Falsifiable next steps (none run here)

1. **Read the Windows event logs for the seven UTC windows** (read-only and cheap; out of this note's scope because it is not saved run evidence). The windows are 04:58:08–04:58:10, 04:58:40–04:58:43, 04:59:11–04:59:18, 05:04:22–05:04:27, 05:27:05–05:27:11, 05:27:55–05:28:04 and 05:28:21–05:28:29. Check Defender operational, VSS, Ntfs, disk and kernel-power logs. If Defender scan or VSS events consistently overlap the windows, that supports the matching H1 sub-hypothesis. If no event overlaps, that weakly argues against those two.
2. **Add a metadata canary next to the existing one.** Each second it would create a temporary file, write it, close it, rename it and stat it, in the bed folder and in one bot folder, recording its own gap. *Prediction under H1:* during every joint client stall of 3 s or more, its gap exceeds 2 s while the held-handle canary stays at or below 1.02 s. *Falsified* if it stays at or below 1.1 s through a joint stall of 3 s or more.
3. **Add a pure-timer worker thread inside each client** that does no file input or output. *Prediction under H1:* it keeps a gap of 1 s or less while the main loop stalls, meaning the main thread is blocked in a call and the process is not suspended. *Falsified* if it stalls along with the main thread.
4. **Guard phase test on new runs only.** Run the same offline fixture with `guardEveryMs` set to 47,000 (an existing runner option). Predeclare the rule: H2 is supported if at least 3 joint-stall onsets fall within 1.5 s of a fixed offset after a guard start, on the new period. It is rejected if onsets show no cluster within 1.5 s of any fixed offset.
5. **Time the board lock wait and fsync** (development-only instrumentation, for example in a timing log). *Prediction if the board amplifies:* some joint stalls show one bot's lock wait roughly equal to the peer's fsync time. *Rejected* if lock waits are always under 100 ms during joint stalls.
6. **Quiet-host comparison.** Run the same fixture with and without other offline trials on the machine, predeclaring the joint-stall rate per hour as the measure. H1 with outside load as the trigger predicts a clearly lower rate on a quiet host. Excluding the bed folder from antivirus scanning is a security choice for Walter, not for an agent.

## Lessons for the hillclimber guides (for the parent to fold in)

- **Transfers to other projects: a health canary vouches only for the calls it makes itself.** This canary writes through a held-open handle on a separate thread. It reported "healthy" while three processes were blocked on file calls, including its own process's main thread. Make a canary exercise the same calls as the work it vouches for. Otherwise "the host was fine" is an untested claim.
- **Transfers: matching end times are stronger evidence of a shared cause than overlapping windows.** Overlap within a 1 s tolerance cannot separate "both busy" from "both blocked by one thing". End times that match to the millisecond across processes can, and so can entries that are out of phase but leave together. Log end time and duration, not only "a stall overlapped".
- **Minecraft-specific: two bots started together from the same code run their periodic timers in phase.** This inflates co-occurrence. Use a restart (or a deliberate start offset) as a natural control.
