# Four iron ore mined, zero picked up (387c632 dev-01 run)

13 December 2026, UTC. Read-only follow-up to the dev-01 diagnostic `docs/OFFLINE-IRON-387C632-DIAGNOSTIC.md`. It covers one retained private run, iron-shaft-round-trip-20261213-091858, on 387c6324e. No other run, live server, world save or server jar was opened. The original analysis used unmodified production code. Paths below are relative to that run's folder under the offline root.

## Answer

**The cannot-harvest flag is unrelated to the iron.** It records one stone block, 5 min 16 s earlier and about 30 blocks away, with a torch in hand for one 250 ms sample.

**The bot dug the four ores from one spot and never moved toward the drops.** That spot was just outside collection reach. The pickup routine after each dig ended in under 0.24 s, started no walk and collected nothing. Under one stated assumption about rock the run did not record, a reproducer shows one possible cause: the torch the bot placed at the only two-high entrance, 250 ms before the first dig, makes the pickup code find no place to stand.

**The judge's "raw iron" check passed on the server's mining statistic, not the bag.** Samples never showed raw iron, so "back on the surface after the iron" had no start time and failed.

## Timeline

Run seconds are UTC minus 09:19:39.0. Sample t=703.2 and the telemetry row at 09:31:22.200 both put the bot at x=8.55.

| UTC | Event | Source |
| --- | --- | --- |
| 09:25:44.543 | Dig start on stone (2,57,-3) recorded with a torch in hand. In the same millisecond the ledger records a torch placed at (2,57,-2). At .571 the hands log records a torch to stone_pickaxe swap (lighting/torches.js:47 against skills.js:1190). By .795 the sample shows the pickaxe again. | `bot/brain/state/telemetry/windows/w1797153956-flagged.json`, `bot-shared/ledger/a7a4/OzoOffline.jsonl` line 158, `bot/idle.log` line 378 |
| 09:25:53.648 | That stone finishes. The 8.4 s gap overlaps the 8,370 ms event-loop stall ending 09:25:53.649 in the diagnostic. Nothing records whether it dropped cobblestone. | Same window, ledger line 159 |
| 09:25:56.080 | `cannot_harvest` flag, n=1, the stone example above | `flags.jsonl` line 2 |
| 09:30:48.9–57.7 | Eight coal ores dug around (9–10, 48–49, 23–24), collected by proximity (pickup events 09:30:52.923 and 09:30:58.173) | Ledger, window `w1797154383` |
| 09:30:58.1–58.6 | Cobblestone placed at (10,48,23), (10,49,23), (8,48,23), (8,49,23) | Ledger, window |
| 09:30:58.741 | Iron step returns "tunnel 20 blocks, mined 8, iron +0 (length)" | Journal, sample note |
| 09:30:58.9–09:31:00.3 | Storage-room step fails, 15 no-path rows | Journal, window |
| 09:31:00.575 | **Torch placed at (10,48,24)**, the open cell between the bot and the ore | Ledger, window |
| 09:31:00.605 | `gather` starts with count 6 and the regex for iron, gold, diamond, redstone or lapis ore. This is the plan.js non-trip branch: radius 7, dig on. | `bot/brain/state/journal/2026-12-13.jsonl` line 351 |
| 09:31:00.825 → 05.245 | iron_ore (10,48,25) | Dig start: window sample. Completion: ledger line 274 |
| 09:31:05.417 → 09.813 | iron_ore (11,48,25) | Line 275 |
| 09:31:10.049 → 14.375 | iron_ore (10,48,26) | Line 276 |
| 09:31:14.595 → 18.954 | iron_ore (11,48,26) | Line 277 |
| 09:31:19.494 | gather outcome: failure, checked, gain 0 of 6 asked, walked 0. "reported 4, the world shows 0" | Journal |
| 09:31:19.686 | Note "mine: 4 ore block(s) the shaft had exposed, iron now 0" | Window sample |
| 09:31:20.3–21.8 | Cobblestone wall (8,49|48,23) removed. The bot steps west toward x=8.79, and one pickup event at 21.773 collects cobblestone. | Ledger, window |
| 09:31:22 onward | Tunnel west along z=23. The bot never returns. | Window, `samples.jsonl` |

## Tools and positions while the iron was dug

Every 250 ms sample from 09:31:00.825 to 09:31:18.922 shows the stone_pickaxe in hand. All show `dg` iron_ore, on the ground, with no motion and no nav goal, at (9.62, 48, 23.49). All four iron dig events have held stone_pickaxe and harvestOk true. The pickaxe was right for iron.

From (9.62, 23.49), the horizontal distances to the ore centres are 2.19 to 3.03 blocks. Along z the gap is 2.01 or more. Vanilla collection reaches roughly 1.425 blocks along each axis (player box widened by 1, plus the item half-width). That approximate rule is used here and in the test.

No sample from 09:31:05 to the run's end, in either the 250 ms window or the 3 s server samples, is closer than 2.19 blocks. No pickup event occurs between 09:30:58.173 and 09:31:21.773. Server samples never show raw_iron or iron_ingot.

## Why the pickup found nothing to walk to

The production path is `S.gather` → `S.mine` → `S.digBlock` → `S.pickup(6, 4000)`, in `brain/autopilot/skills.js`. The run's copy matches 387c632 apart from line endings, and the following observations describe that version:

1. **The first scan can precede the drop.** Mineflayer 4.39 `dig` sets the block to air locally when its own timer ends. That local update resolves the dig promise potentially before the server has sent the item entity (`mineflayer/lib/plugins/digging.js`, `finishDigging` and `onBlockUpdate`). `S.pickup` has no settle delay, so its first scan after dig 1 can miss the new drop. The later scans after digs 2–4 and the wall digs at 09:31:20–21 could see the earlier iron drops.
2. **The stand filter rejects a torch.** `pickupCell` marks a drop cell blocked when the cell above is a full cube. `pickupStand` then looks for a side cell within 1.25 blocks, with air at feet and head and a full cube below. It tests feet and head with `/^(air|cave_air|void_air)$/`, so a torch cell fails.

The run never recorded the y49 blocks above the ore, or cells such as (9,48,25), (11,48,24) and (12,48,25). The available world snapshots cover other places. If the rock there was solid, the four drops lay in a one-high 2×2 pocket. The only two-high opening toward the bot was (10,48,24), which held the bot's own torch. Every scan would then find no stand, start no walk and return at once. That matches the recorded gaps between dig completion and the next dig start: 0.17, 0.24 and 0.22 s. It also matches the absence of nav goals and no-path rows during the gather.

**Unproven:** the rock above the ore, the item entities' real positions, and the exact branch `S.pickup` took. The early-exit guard on an existing pathfinder or nav goal, or drops not yet tracked, would leave the same traces. Sampled goals were empty, which argues against the first.

## Reproducer

`test/offline-iron-387c632-pickup.test.js` uses the existing pickup rig with the real skills, navigator, pathfinder and physics. Coordinates are shifted by (-9, +16, -23). It rebuilds the recorded cells: bot spot, coal cuts, cobblestone walls, torch and mined ore. Unrecorded rock is filled as stone. Item positions are block centres, which is an assumption.

* The mining spot is outside collection reach of all four ore cells.
* Before the fix, with the torch at (10,48,24), `S.pickup(6, 4000)` returns 0, makes no walk and collects nothing. This is the run's outcome.
* Control: with air instead of the torch, it makes one walk to (10,48,24) and collects.
* The pinned minecraft-data 3.117.0 lists iron_ore's material as `incorrect_for_wooden_tool`, and prismarine-block 1.23.0 then gives it no pickaxe speed bonus. The client-side dig time is 4,550 ms for iron ore against 1,150 ms for coal ore of the same hardness. This matches the run: about 4.4 s per iron ore against about 1 s per coal ore. It slowed the iron digs but does not explain the lost drops.

The corrected side-stand filter accepts a floor torch only with an empty bounding box and zero collision shapes. The same simulated pocket now yields one walk and at least one raw iron in inventory while the torch remains intact. Solid, burning, flooded, forbidden, unsupported and low-ceiling entrances still produce zero walks. Run the regression with `node --test --test-concurrency=1 test/offline-iron-387c632-pickup.test.js test/pickup-navigation.test.js`.

## Statistics and the judge

`tools/offline/scenarios.js` (iron-shaft-round-trip) passes "raw iron" when either is true:

* any sample shows raw_iron or iron_ingot in the bag
* the server stat `minecraft:mined` / `minecraft:iron_ore` is above 0

The result's check value is the boolean `true`, which is what the stat branch returns. "Back on the surface after the iron" needs the first bag sample with iron, so it failed. The result also has the stage "first raw iron" null, step seconds iron 278, outcome bot-failure, and flags by kind including cannot_harvest 1.

Recalled from vanilla server code, not checked against 1.21.6 here: the mined stat is awarded in the same call that spawns drops, and only with a correct tool. If that holds, the stat implies raw iron items existed in the world.

## Evidence gaps

* The run folder keeps no server stats file. Only the boolean judge value survives. The ledger shows 4 iron_ore digs. The diagnostic's "four iron ore mined" is not independently checkable here.
* Item entities are not recorded: spawn, position, merge, despawn or destruction.
* No block data for the rock around (10–11, 48–49, 24–27).
* Telemetry records dig start from 250 ms samples, so starts can be up to 250 ms late. The ledger completion is the client's local air update, not server confirmation.
* Whether stone (2,57,-3) dropped anything is not recorded. The 8.4 s dig overlaps an event-loop stall.

## Lessons (candidates for the hands-off loop guide, not yet added)

* **General:** a judge that credits one stage by a proxy signal and the next stage by a different one can pass the first and fail the second for the same event. Give one stage one signal, or report both signals side by side.
* **General:** an agent's own markers can block its own recovery. Here a light source turned the only access cell into "not air". Recovery filters should treat passable, non-colliding blocks as open.
* **Minecraft-specific:** a pickup scan straight after a client-resolved dig can miss that block's drop. A short settle, or a final sweep after a batch, would cover it.
* **Minecraft-specific:** client dig timing follows library material tables, and differs between iron and coal in this fixture. Server timing was not measured.
