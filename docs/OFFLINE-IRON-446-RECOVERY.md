# #446 shaft recovery after a repaired rung

The [December 12 trials](OFFLINE-IRON-446-3051828-vs-0f50bf4.md) exposed two distinct stalls. Both can be reproduced with the installed movement simulator. Their exact cause on the server remains unverified.

## Evidence from the two retained runs

I read the samples, action journal and shaft ledger under `~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-<id>/` and checked the registry and mission state. Both development runs used candidate `0f50bf4`. Times below are UTC or elapsed sample seconds.

* **054034, dev-03.** At (10,28,3) the bot removed its torch at 05:50:02.142, placed the ladder at 02.530 and dug the stone below at 03.295. At 560.3 s its position was (10.18,28,3.5). It then climbed out. The journal reported an interrupted extension at 05:50:23.086 and two failed descents lasting 40.742 and 40.332 seconds. All 36 samples from 597 through 704.4 s put it at (10.51,64,3.5). The Y27 ladder arrived only at 05:55:01.984 after the mission failed. The final Y21 registry includes later work.
* **051010, dev-01.** After the checked home smelt at 05:17:01, a descent failed at 05:18:34.257 after 42.361 seconds. All 26 samples from 457.9 through 535.1 s show (10.51,64,3.51). The bot later descended and its saved mission retained one delivered ingot. This run did not demonstrate a second delivery.

The old descent cleared the controls once and waited up to 40 seconds. Its centering tolerance included the top of the ladder plate. A separate three-second wait after a break could leave the player standing partly on the floor beside the opening. The mission also accepted positions up to two blocks from the bottom, including a different cell.

## What the fixtures establish

The Node tests use real mission selection of the shipment, the iron step, ladder navigation, dig checkpoints and home receipt checks. The integrated fixture scripts world ticks, branch yields, path requests, registry storage and inventory changes. It starts with a Y32 foot and injects a torch during extension to Y24. It reconstructs the order of events around Y28, not the entire run or the original torch writer. A forced jam survives the corrective moves, so the bot must ascend, re-enter, secure Y27 and then continue. A second fixture reloads the mission store after each of two loads. Verified deliveries of one and three leave four credits and both pre-existing raw items intact.

Separate tests use Prismarine Physics 1.11.1 and Minecraft 1.21.6 block shapes. An east backing puts the plate at X10.8125. With a player half-width of 0.3, X10.514 overlaps it and rounds to the sampled X10.51. X10.18 overlaps the adjacent floor where a west branch is open. Both poses remained stationary for ten ticks before recovery. The simulator reached the physical Y28 and Y27 cells respectively after correction. Rounded samples cannot establish exact overlap, branch geometry, player velocity, server corrections or competing control writes. No improvement in world success rate follows from this experiment.

## Recovery and reproduction

Expedition descents check vertical progress. After 500 ms without progress they can tap forward for 50 ms toward the clear part of the column, at most three times per slide. The next cell is checked again after turning. An unsafe landing blocks a drop correction. Abort releases controls. A failed surface entry holds that trip and depth for up to two minutes in memory, reopening on descent or a changed shaft or depth. A reload clears this temporary hold. Cargo return bypasses it.

Extraction requires feet in the registered column at the recorded level with a ladder. An interrupted worker may instead enter the existing one-cell repair path, which must verify its new foot before extraction. No goal, judge, mission budget, survival priority, free-time rule or default setting changed.

Run from the checkout with Node 22.23.5 and the installed dependencies.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-name-pattern='446:' test/fix-flag-custom-shaft-round-trip.test.js
node --test --test-concurrency=2 test/autopilot.mission.test.js test/autopilot.mission.picker.test.js test/autopilot.retry.test.js test/autopilot.retry.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/fix-flag-custom-ladder-shuttle.test.js test/fix-finding-ozo-iron-goal-shaft-shuttle.test.js test/fix-finding-ozo-shaft-top-exit-jam.test.js test/safety.survival.test.js test/whimsy.interests.test.js
```

For the negative control, export `brain/` and `package.json` from `1cab9c008411a91a01c815bb7ccbf130993db682` to a temporary directory, copy the updated test into its `test/` and run the first command there. Eight of nine failed on base, including the exact interrupted drop followed by two no-path results. The unsafe-landing control already passed. All nine passed with the patch, and all 150 tests in the broader command passed with zero skips. No server, held-out world or paid call was used. The 16-ingot mission and #446 acceptance trials remain open.
