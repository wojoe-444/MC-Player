# Learning v2 timing rehearsal

This is the disposable Stage 1 check in [the preflight audit](AUDIT-LEARNING-V2-PREFLIGHT.md). It measures resume timing only. It cannot establish learning or authorize study initialization.

## Offline checks

From the checkout with the shared `learning-trial.clocksMatch` export, run these commands in PowerShell.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.learning-rehearsal.test.js
node tools/offline/learning-rehearsal.js --dry-run
```

No arguments also prints the plan. Neither form looks up the bed. Only the following exact argument starts field play. Reserve about 15 minutes under representative load, with the game closed, a clean checkout and the normal offline setup ready.

```powershell
node tools/offline/learning-rehearsal.js --play-rehearsal
```

The driver locks the default offline bed once, prints a private STOP path on stderr, checks resources and freezes the clean HEAD and first-life inputs in a new `rehearsal-*` directory. Create the indicated STOP file to interrupt. Each session repeats preflight and uses the learning bed's launcher, worker guard, bot and verified shutdown. The driver rechecks frozen inputs after each session. A failed session ends the series without retry. A completed session outside the timing bounds still contributes diagnostics.

An inert client stages one origin. Each arm gets a separate copy of that stopped world, with the origin state for retained and fresh state for reset. The inert origin has no learned history. Both arms share a seed within each pair. Order alternates across four pairs. No arm's output feeds another. There is no study ID, ledger, scoring or resume operation. The private tree is removed on return, including handled failures. Forced termination can leave files and children behind. Follow the [field card](LEARNING-TRIAL.md) precautions before another run.

## Reading the JSON

* GO requires verified completion, eight 600-tick resumes starting 0–10 ticks after the origin save, 0–20 ticks of overshoot, and four pairs passing the study's clock check and identical live hashes. The clock check retains the study's projected probe endpoint. Overshoot uses frozen active ticks. The later saved end is recorded separately.
* Each arm includes the clock, drift, live player record, hash, overshoot and timing. Process list time is reported for setup and each preflight. Worker scan durations include worker startup and exit. `doneObservedToFreezeMs` measures first launcher detection of Done through the freeze acknowledgement. The actual server emission time is unavailable. Polling every 500 ms and event-loop stalls can hide earlier delay. Saved-clock drift captures ticks before detection too.
* Null timing on a resumed arm, missing scans, incomplete evidence or any failed gate gives NO-GO and a nonzero exit. The origin has no resume timing. Unrun rows say missing. Setup errors can produce only a NO-GO error. Diagnose failures, fix and repeat once. A second failure calls for redesign before study initialization. Never pool these runs with study evidence.
