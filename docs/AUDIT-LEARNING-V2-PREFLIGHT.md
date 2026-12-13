# Review: #470 learning protocol v2 before a freeze

**Reviewed revision:** main at `7180c25` (#558, `settled-base-learning-v2`). **Scope:** whether the v2 fixes for F1, F4 and F5 from [the earlier audit](AUDIT-SETTLEMENT-LEARNING.md) give probe evidence that can be interpreted, and what to check before `init`. **Method:** I read the harness (`learning.js`, `learning-trial.js`, `learning-bed.js`, `experience-route.js` session, `guard.js`, `bench/lib/server.js`) and the brain's daylight gates. Then I drove the real `R.session` and the real `learning-bed` `play()` against a model server clock in [`test/offline.audit-learning-v2.test.js`](../test/offline.audit-learning-v2.test.js). **Not done:** no server, bed, study `init`, live or held-out data, deployment or paid calls. Production code, existing tests and guides are unchanged. Nothing here measures how the bot plays.

## Integration follow-up

The same 1.35-second synthetic stall still disqualified a pair after #559 moved process scans into workers. Workspace checks can still block. On a saved learning world the first command after connection is now tick freeze, before the first post-launch workspace check. Ordinary route trials and fresh-world staging keep their existing order. The guard remains active. The model now implements the verified shutdown required by #559. V2 retains the original failure as a control with the hook disabled. V3 requires matched starts with the hook enabled.

This cannot recover ticks elapsed before the connection opens. The 20-tick pair tolerance is unchanged. C and D now retain natural time, report per-arm opportunities, separate idle ties in regression V4 and require the original clean checkout for reports. See the [prespecified analysis](LEARNING-TRIAL.md#prespecified-analysis). The findings below describe the reviewed revision. A guarded rehearsal remains outstanding. No study has been initialized.

## Original recommendation

**NO-GO for `init` on `7180c25`. GO once fix A lands, V3 passes and the rehearsal below passes. Fix B, or at least fix C, should land in the same pre-freeze change.**

The v2 changes themselves hold. Ambitions is null in every window (L6 regression). Raw idea counts are kept but not scored. The phase screen is cheap: at the full 20-tick jitter it rejects about 2% of uniformly placed starts (V5). The problems are elsewhere:

1. **Harness timing can decide whether a pair is eligible** (V2, V3). The 20-tick tolerance is 1.0 s of wall time. Nobody has measured how far apart two probe arms start. The harness can run synchronous work after the server is up and before the first `tick freeze`. One guard process scan alone took 1.33–1.42 s here (27–28 ticks).
2. **An eligible pair is often not informative** (V4, V5). The protocol inherits the probe's start time of day from the campaign. Then the bot's own daylight gates can close most of a 6,000-tick window. Two metrics are always defined but likely to tie. Navigation depends on the time of day. Recovery is close to always null with mob spawning off. The summary counts ties with no opportunity as measured ties.

Neither issue can be fixed after `init`, because changing the harness requires a new study. Each fix is small.

## Can a five-minute probe after a normal resume produce eligible observations?

**Yes in principle, but eligibility is not under the protocol's control, and eligible does not mean informative.**

* **An honest pair passes.** `CONTROL V1` runs two probe arms through the real session and `play()`. The model server ticks at 20 per second from "up" until frozen. Both arms start 0–2 ticks after the saved gametime. The pair is matched and the efficiency delta is 0.
* **What happens on a real resume.** `bench/lib/server.js` polls the log for `Done (` every 500 ms. That poll delay alone is up to 10 ticks. It then connects RCON, retrying every 500 ms (10 more ticks per retry). The world ticks the whole time, since `pause-when-empty-seconds=0`. Control then returns to `R.session`, which calls `monitor.check()`. That runs `learning.js` `check()`, which walks the **whole study workspace** (`checkResources` → `F.dirBytes`) whenever 30 s have passed since the last walk. Only then does `play()` send `tick freeze`, and that first `cmd` calls `check()` again (`LIMIT V2` records the order `server up, harness check, harness check, tick freeze`). Separately, the session guard runs every 30 s. It calls the same `check()` and then a synchronous PowerShell process scan that blocks the event loop. Whether a walk or a scan falls between "up" and the freeze depends on where two 30-second wall-clock timers sit relative to Java startup. The harness does not control that.
* **The cost of one stall.** One process scan took 1,415, 1,345 and 1,330 ms on this machine (3 runs, `G.listProcesses()`, low load). That is 27–28 ticks. One workspace walk over a 1,405-file checkout took 139–266 ms. The day-25 workspace also holds the code archive, `fresh` and at least 11 try folders, each with a world and state, and it grows to day 100. Its walk time was not measured. `GAP V3` adds one 1.35 s stall to one arm. Its start drifts by 27 ticks, the pair is confounded, and every probe delta becomes null. Under heavier load the scan is slower.
* **The fix direction works in the model.** `CONTROL V3b` sends `tick freeze` inside the launcher immediately after RCON connects, before control returns to any timer. The same stall then costs 0 ticks and the pair matches.
* **Some exposure remains after that fix.** A guard scan that fires while the launcher is still polling for `Done` delays the connect itself. Up to about 10 ticks of poll jitter per arm also remain. Fix B removes the phase risk from both.
* **Eligible ties.** `LIMIT V4` runs four matched probes in which neither arm leaves home, crafts or gets hurt. The summary then reports efficiency and independence as `observed: 4, ties: 4, meanDelta: 0`. It has no field that tells "neither arm had the chance" apart from "equal skill".
* **Opportunity depends on the inherited time of day.** Several of the brain's gates use daytime 1800–11500: wood choice (which otherwise returns no choice) and solo project execution. The scheduler gate stops build, mining and treefarm work at 11500, except mining underground. Travel planning treats 0–11500 as safe. How much the bot still does outside those hours was not measured. If the probe start were uniform over the day, 34.6% of 6,000-tick windows (8,301 of 24,000 starts) would contain **no** time inside 1800–11500, and 44.6% (10,701) at most one real minute of it (`ANALYSIS V5`). This assumes the bot does not sleep through the night, and sleeping is a post-treatment choice. Underground mining is exempt. The real start is not uniform. It is whatever the day-25/50/75/100 checkpoint holds: the staged 1500 plus startup drifts if the bot never slept, and anything at all after sleep skips. The real start is therefore unknown in advance. It can be read offline from the checkpoint's `level.dat` (`readLevelDat().clock.dayTime`) before the probe runs.
* **Metric by metric in one probe.** Efficiency is always defined (crafted delta from the stats file) and likely 0 in both arms. Independence is always defined and likely 1 in both arms, since idleness scores well. Navigation needs a sampled excursion of at least 16 blocks, so it is null whenever the window has no daylight work and nothing pulls the bot out. Recovery needs health at or below 10 and then at least 18 within 6,000 ticks, with mobs off. Only falls, drowning and similar accidents can cause that, so expect null.

## Other checks

| Area | Result | Basis |
| --- | --- | --- |
| Matched clocks (F4 fix) | **Held as arithmetic, fragile in the field.** Same saved gametime, ≤20 ticks, same day, consistent daylight, same phase at start and projected end. The phase screen costs ~2% at full jitter (`V5`). The input it gates on is not controlled (`V2`, `V3`). | Tests, plus one local timing measurement |
| Ambitions retired (F1, F5) | Held. Null in both kinds of window, summary `observed: 0`. | Existing `REGRESSION L5`, `L6` |
| Surviving raw metrics | Held as raw-only. `counts.ideas` keeps F1's structural bias in probes, since only retained can propose a revisit. Never subtract it across arms. | Reading, `L6` |
| Reset integrity | Held, by reading. Registry, placed blocks, bases, ledger and claims all point into `sharedDirOf(bot)` inside `brain/state`, which reset replaces. The bot folder is rebuilt every session. Physical world evidence is shared by design. | `runner.botEnv`, earlier `CONTROL L1/L2` |
| Live-state gate | **Residual risk, not executed.** `tick freeze` does not freeze players. Between login and the `live` sample the server still ticks the bot's own entity. Natural regeneration or hunger can then make `hp`/`food` differ between arms, which confounds the pair. Movement fails the `position drift` assertion and suspends the attempt. This is unlikely for a full-health bot standing still. | Minecraft 1.20.3+ tick semantics, from memory |
| Final overshoot | Low risk. A scan during the last approach adds ~27 ticks against the 100-tick tolerance. A scan near 5 s under load would suspend the attempt, and the 54-attempt budget leaves only 5 spares. | Reading, measurement |
| Code freeze | Held for `step`/`resume`. Each step needs a clean HEAD equal to `plan.head`, re-freezes after play and re-hashes the installed code. **`report` is not pinned.** It checks only the `policy` object, and the phase table and scoring live in code. A later checkout that edits `phases`, `score` or `clocksMatch` without changing `policy` silently re-scores a v2 ledger. | `learning.js` lines 71–75 |

## Fixes, smallest first

* **A (required, a few lines in `learning-bed`, not the shared session).** Pass `R.session` a `launch` that wraps `S.start` and sends `tick freeze` as its first RCON command **when resuming a saved world**. Origin staging still runs unfrozen. The freeze command is written before control can return to a timer, so later checks cannot charge ticks. Record `zero - saved` per arm as now, plus the wall milliseconds from `Done` to freeze. Drop the `todo` on `GAP V3`.
* **B (recommended, protocol).** Standardize the probe's daylight. While frozen, after the live checks, issue `time add ((2000 - daytime) mod 24000)` in both arms, so each starts at daytime 2000 on the same day. 2000 is the start of daylight work, and the window 2000–8000 lies wholly inside it. Then gate on: same saved gametime, both gametime drifts ≤ 600, identical normalized day and daytime. This removes both the phase lottery and the opportunity lottery. Startup jitter then moves only random world ticks. Never apply it to campaign blocks. Both arms see the same jump against their remembered clock.
* **C (reporting, required if B is declined).** Record per probe pair the start daytime, the projected daylight-work overlap, and each arm's trips, crafts and injuries. In the summary, separate ties where both arms had zero numerator and zero opportunity from other ties. Preregister recovery, and navigation for windows with no daylight work, as expected null. Say that a tie without opportunity is not evidence of no effect.
* **D (low).** Make `report` warn or refuse when the running checkout differs from `plan.head`, or add a hash of `learning-trial.js` to the plan.

## Cheap finite preflight

**Stage 0, offline, a few minutes, now.** Run the field card's two offline commands and this file.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.audit-learning-v2.test.js
```

On `7180c25`: 6 tests, 5 pass, 1 `# TODO` (`GAP V3`). After fix A: 6 pass, with the `todo` mark removed. This took 9–17 s here. One run had a single test take 13 s, which was machine noise. The process scan was timed with `node -e "const G=require('./tools/offline/lib/guard');for(let i=0;i<3;i++){const t=performance.now();G.listProcesses();console.log(performance.now()-t)}"`.

**Stage 1, bed rehearsal, after the fixes, at most about 15 minutes, before `init`.** This is not a study, so nothing is charged, kept or pooled. Use a disposable workspace, one server at a time and the usual guard and lock. It needs a small driver that does not exist yet, either a `learning.js rehearse` subcommand or a scratch script calling `B.run`.

1. Stage one origin.
2. Run **4 pairs** (8 sessions) of 600-tick resumes from that same origin checkpoint. Use the real launcher, session, guard and bot, alternating arm order. Each session should take about 1–1.5 min.
3. Record per arm: `zero - saved`, the milliseconds from `Done` to freeze, every guard scan's duration, the `live` record, and the final overshoot.

**GO** if all 8 arms start within 10 ticks of the saved gametime, all 4 pairs pass `clocksMatch` with identical `live` hashes, every overshoot is ≤ 20 ticks and no attempt is suspended. These bounds are half or less of each tolerance. If anything fails: **NO-GO**, fix it and repeat once. If it fails a second time, stop and redesign the clock gate (fix B makes it much more lenient). Rehearse at the machine load expected during the study.

**Stage 2, inside the study, no extra sessions.** Before each probe pair, read the retained checkpoint's `level.dat` daytime offline. Record the predicted daylight-work overlap before any outcome exists. With fix B, assert that it is 6,000. This replaces "look at the first probe's counts before spending the budget", which peeks at outcomes.

## What transfers beyond Minecraft

* **A matching tolerance is only as good as its noise budget.** Measure the jitter between arms before choosing a tolerance. Then make sure nothing unrelated runs between "the system starts" and "the clock stops": watchdogs, disk checks, process scans. Generic to any paired replay of a live system.
* **Freeze first, check later.** Put the action that pins the experimental clock right after the connection, ahead of any timer-driven housekeeping. Generic.
* **Eligible is not informative.** A pair can pass every matching gate and still offer neither arm a chance to differ. Report opportunity next to each tie, or standardize the conditions that create it. Generic to ablations of memory or skill.
* **Control the conditions you can control.** Time of day is a covariate the harness can set identically for both arms at no cost to validity. Inheriting it from history adds a lottery. Specific to simulators with a controllable clock, but the principle is generic.
