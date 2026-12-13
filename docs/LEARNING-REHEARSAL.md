# Learning v2 timing rehearsal

This is the disposable Stage 1 check in [the preflight audit](AUDIT-LEARNING-V2-PREFLIGHT.md). It measures resume timing only. It cannot establish learning or authorize study initialization.

**Stage 1 remains NO-GO.** Both field attempts are exhausted. The first report (#584) records a disk refusal without the failing reading. The second (commit 4cded40) names Health without identifying which observation failed. The diagnostic changes below have synthetic coverage only. No further field attempt or study initialization is authorized by these checks.

## Offline checks

From the checkout with the shared `learning-trial.clocksMatch` export, run these commands in PowerShell.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.learning-rehearsal.test.js
node tools/offline/learning-rehearsal.js --dry-run
```

No arguments also prints the plan. Neither form looks up the bed. The field behavior below is documented for interpreting the two reports.

The driver locks the default offline bed once, prints a private STOP path on stderr, checks resources and freezes the clean HEAD and first-life inputs in a new `rehearsal-*` directory. Create the indicated STOP file to interrupt. Each session repeats preflight and uses the learning bed's launcher, worker guard, bot and verified shutdown. The driver rechecks frozen inputs after each session. A failed session ends the series without retry. A completed session outside the timing bounds still contributes diagnostics.

An inert client stages one origin. Each arm gets a separate copy of that stopped world, with the origin state for retained and fresh state for reset. The inert origin has no learned history. Both arms share a seed within each pair. Order alternates across four pairs. No arm's output feeds another. There is no study ID, ledger, scoring or resume operation. The private tree is removed on return, including handled failures. Forced termination can leave files and children behind. The [field card](LEARNING-TRIAL.md) describes the safety precautions.

## Reading the JSON

* GO requires verified completion, eight 600-tick resumes starting 0–10 ticks after the origin save, 0–20 ticks of overshoot, and four pairs passing the study's clock check and identical live hashes. The clock check retains the study's projected probe endpoint. Overshoot uses frozen active ticks. The later saved end is recorded separately.
* Each arm includes the clock, drift, live player record, hash, overshoot and timing. Process list time is reported for setup and each preflight. Worker scan durations include worker startup and exit. `doneObservedToFreezeMs` measures first launcher detection of Done through the freeze acknowledgement. The actual server emission time is unavailable. Polling every 500 ms and event-loop stalls can hide earlier delay. Saved-clock drift captures ticks before detection too.
* Null timing on a resumed arm, missing scans, incomplete evidence or any failed gate gives NO-GO and a nonzero exit. The origin has no resume timing. Unrun rows say missing. Setup errors can produce only a NO-GO error. Never pool these runs with study evidence.

## Failure evidence after cleanup

Each attempted row owns a small in-memory record under `timing.diagnostic`. The bed updates it before potentially failing operations. An exception can discard the session result without discarding those observations. Read the phase and command together. For example, `startup` Health precedes the zero clock, while `play` Health follows an active clock read. No extra queries or retries are issued.

* `clock` fills in as measurements arrive. The latest game time and active ticks can advance beyond `lastSample.ticks`. Only a complete position, health and food sample replaces the previous one. The count includes the startup sample at relative tick zero. A startup failure can leave only the saved time.
* Commands use fixed labels. Failure categories distinguish missing entities, rejection, empty or malformed observations, timeout, transport, client exit, guard and other validation failures. Raw exceptions, commands with arguments, replies, log lines and memory filenames stay out of the report. The private operator STOP instruction stays on stderr.
* On a play exception the bed snapshots child state before normal disposal. It checks at most the final 32 KiB of each client and server log for end or kick markers, server disconnect and the latest matching lag warning in milliseconds and ticks. A guard may already have killed the child. Missing files, delayed writes and rotated logs can hide events. A false flag means no match in the inspected bytes. These signals cannot establish causation.
* `resources.disk` holds measured free MiB and the effective requirement, the larger of 6,000 MiB and the configured guard minimum. A missing reading refuses play. The workspace check records bytes and the exclusive cap. A refusal latches so a later reading cannot overwrite it. Cleanup and lock release failures also force NO-GO.
* Only returned, verified results can supply gate evidence. A complete origin, full kit, clock fields, guard timings and complete active samples through the target are required where applicable. A failed or incomplete row cannot match its partner. No partial sample, log marker or diagnostic clock substitutes for a missing observation.

The serial synthetic test injects the same Health rejection at startup and after one complete active sample. In the latter case the clock reaches 500 active ticks and the last complete sample stays at 250. It checks the report after temporary files are gone, including planted private text, missing rows and pair failures. Separate cases exercise disk refusal, missing observations and command categories. Neither historical reading can be recovered. Client state, lag, the cause of the Health failure and whether all eight resumes can meet the original gates remain unknown.
