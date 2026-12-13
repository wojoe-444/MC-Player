# Last iron drop after local dig completion

Offline differential on d8d67ae, 13 December 2026. A single extra pickup call recovered one raw iron when tracking began 50, 150 or 250 ms after the final dig. Each recovery cost 900 ms and one extra walk of 2.24 blocks. Tracking at 300 ms missed both scans. This establishes a possible timing failure in isolation. It cannot establish how often it happens or explain the earlier four-ore run, which lacked entity timing.

## Experiment

Each arm starts in a fresh flat world with the bot at (0.5, 64, 0.5), a stone pickaxe and one ordinary iron ore at (3, 64, 0). There is no next dig or sweep. Both arms use the real S.mine, approach, tool selection, dig verification, S.pickup, navigator, pathfinder and physics. The rig scripts bot.dig with the block library's 4,550 ms dig time and a local air update. The unchanged control leaves the ore in place. Verification is client-side only.

Baseline returns after S.mine. The test wrapper waits 250 ms only after success, confirmed air, an unchanged raw iron count and available space. It checks cancellation, context, space and gain again, then allows one more S.pickup(6, 1250). Only during this call, the fixture filters item candidates to identified raw iron within one block of the mined cell centre at floor height. This keeps unrelated drops from starting a walk. The original pickup retains its normal internal loop. The extra call and wait have a combined budget of 1,500 ms in this fixture.

Times below measure skill return from local dig completion. Add 4,550 ms for total skill time. Both worlds advance for 2,000 ms after completion even when the skill returns immediately. Inventory is final raw iron gain. Walks count actual navigator starts. Distance sums physics displacements through the observation window, including coasting. Each pair reads baseline / retry.

| Script | Return ms | Iron | Walks | Blocks |
| --- | ---: | ---: | ---: | ---: |
| Tracked at completion | 700 / 700 | 1 / 1 | 1 / 1 | 2.52 / 2.52 |
| Tracked at +50, +150 or +250 ms (each) | 0 / 900 | 0 / 1 | 0 / 1 | 0 / 2.24 |
| Cobblestone +100, iron +150 | 0 / 900 | 0 / 1 | 0 / 1 | 0 / 2.24 |
| Tracked at +300 ms | 0 / 250 | 0 / 0 | 0 / 0 | 0 / 0 |
| No drop or cobblestone alone | 0 / 250 | 0 / 0 | 0 / 0 | 0 / 0 |
| Iron +100, other player collects +150 | 0 / 250 | 0 / 0 | 0 / 0 | 0 / 0 |
| Full bag or unchanged ore | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Iron +100, fire appears +150 | 0 / 250 | 0 / 0 | 0 / 0 | 0 / 0 |
| Iron +100, zone closes +150 | 0 / 400 | 0 / 0 | 0 / 0 | 0 / 0 |
| Iron +100, cancellation +150 | 0 / 250 | 0 / 0 | 0 / 0 | 0 / 0 |

The zone refusal happens inside S.goto before navigation starts. Pickup still waits 120 ms, rounded to 150 ms by the clock. Cancellation propagates at the next checkpoint after sleep, 100 ms after the signal. No arm collected cobblestone.

## Limits and reproduction

Tracking inserts a stationary item with readable metadata before resolving waits on the same 50 ms tick. That ordering matters at +250 ms. Bot collection starts at +500 ms from local completion with a 1.425-block horizontal threshold per axis. The competing collector directly removes the entity to simulate a race. These are scripted inputs, without server timing, scatter or packet measurements. A nearby unrelated raw iron could pass the filter and missing metadata could hide the intended drop. The temporary method override assumes one owner and is confined to the test. The results support testing a targeted final scan where a missed item matters. They do not establish an optimal delay or justify waiting after every dig.

Run from the repository root in PowerShell. Each test prints both measurements and scan times in milliseconds.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/iron-final-drop.test.js test/offline-iron-387c632-pickup.test.js test/pickup-navigation.test.js
```

All 53 tests passed, including 14 paired scenarios. No production files changed.

## Follow-up with ordinary autonomous gathering

On 003cc3d the mixed-ore gather call already yielded once after mining. When it reported one block mined and the inventory showed no matching gain, the skill contract also requested an inventory sync. In the rig that gave the bot 50 ms plus the existing 500 ms sync before returning. I reproduced zero gain at +50 ms with the unmodified gather code.

The new gather code watches for item spawns in the exact mined cell during this existing window. The next mining attempt discards the previous watch. On return it removes the listeners, checks the task and time left, and allows one ordinary pickup attempt targeting only the newly observed raw iron. No callback moves the bot. The attempt is capped at 1,250 ms and by both remaining budgets. The contract still records the inventory it saw before recovery. Gather still returns the number mined. Callers checking the bag after gather see any additional iron.

The paired fixture uses the shaft's mixed-ore expression, radius 7 and count 6 unless testing a one-block quota. It substitutes 500 ms of simulated time for the inventory sync in an empty crafting grid. The control withholds only the entitySpawn notification. Both arms receive the same itemDrop and entity state. Times run from local dig completion. Values are control / observed.

| Drop or condition | Return ms | Iron gained | Walks | Blocks |
| --- | ---: | ---: | ---: | ---: |
| Already visible | 750 / 750 | 1 / 1 | 1 / 1 | 2.52 / 2.52 |
| +50, +150, +250, +300 or +550 ms | 550 / 1050 | 0 / 1 | 0 / 1 | 0 / 2.24 |
| +50 ms with cobblestone or one-block quota | 550 / 1050 | 0 / 1 | 0 / 1 | 0 / 2.24 |
| +600 ms, missing drop or cobblestone alone | 550 / 550 | 0 / 0 | 0 / 0 | 0 / 0 |
| +150 ms with contract disabled | 50 / 50 | 0 / 0 | 0 / 0 | 0 / 0 |
| +50 ms, 150 ms left after sync | 550 / 700 | 0 / 0 | 0 / 1 | 0 / 0.28 |

The short-budget case started toward a confirmed item with 100 ms left at navigator entry. Either deadline stopped it before collection. A task handoff or changed item metadata during goto's scheduling turn cost one tick and started no walk. Other controls cover cancellation during sync, a competing collector before entity destruction, lost visibility, room and inventory gain, movement ownership, combat, hazards, permissions, stop conditions and a subsequent failed mine.

The sync is conditional. A normal event-loop turn has no guaranteed duration, and at +550 ms the rig delivers the spawn before resolving the sync. Drops that scatter outside the cell or lack readable metadata can be missed. A different raw iron spawning in that same cell could match. These scripted results measure the opportunity, with no estimate of its frequency on a server.

The following serial offline run passed all 182 tests with NODE_PATH as above.

```powershell
node --test --test-concurrency=1 test/iron-final-drop.test.js test/offline-iron-387c632-pickup.test.js test/pickup-navigation.test.js test/skillcontract.test.js test/skillcontract.skills.test.js test/skillcontract.trace.test.js test/audit-iron-injured-no-food.test.js test/review-iron-retreat-liveness.test.js test/skilllearn.skills.test.js test/fix-flag-no-tool-stone.test.js
```

## Integration checks

A stop condition or adjacent lava appearing at 600 ms, during the yield before navigation starts, initially allowed the pickup walk in both cases. The focused pickup now rechecks both conditions during navigation as well as before it. Both cases start zero walks. The combined serial run passed 216 tests, including the two new cases, automatic lighting and navigation handoffs.
