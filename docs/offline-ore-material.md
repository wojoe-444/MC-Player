# Iron ore dig timing on Java 1.21.6

**Recommendation.** Pursue an upstream material data correction. The installed client can account for the full 3,400 ms difference between iron and coal with a stone pickaxe. This is a difference in scheduled waits. The offline evidence cannot establish a server speedup, successful harvest or pickup.

## Reproduce

Run `node --test test/offline-ore-material.test.js test/tooltier.test.js` with the installed dependencies on Node's lookup path. The first test extends the timing case from `737111f:test/offline-iron-387c632-pickup.test.js`. It injects Mineflayer's digging plugin into a local event emitter and calls only `bot.digTime`. Each comparison changes just the material of a fresh Prismarine block to coal's existing material. No client connection, dig execution, timer substitution or shared registry edits are needed.

Installed versions were mineflayer 4.39.0, prismarine-block 1.23.0, prismarine-registry 1.12.0 and minecraft-data 3.117.0. Values below are milliseconds in dry, grounded survival with no enchantments or effects.

| Ore family | Minimum tested pickaxe | Ordinary installed | Ordinary candidate | Deepslate installed | Deepslate candidate |
| --- | --- | ---: | ---: | ---: | ---: |
| Iron, copper, lapis | Stone | 4550 | 1150 | 6750 | 1700 |
| Gold, diamond, emerald, redstone | Iron | 4550 | 750 | 6750 | 1150 |
| Coal control | Stone | 1150 | 1150 | 1700 | 1700 |

## Why the estimates diverge

In minecraft-data's `minecraft-data/data/pc/1.21.6/blocks.json`, iron and coal both have hardness 3 and permit stone picks. Iron's material is `incorrect_for_wooden_tool`. Its entry in `materials.json` has only four wooden tools at 2x. Coal's `mineable/pickaxe` has stone at 4x and iron at 6x. The installed 1.20.4 data also assigns iron ore to `mineable/pickaxe`, useful corroboration across versions.

In `prismarine-block/index.js` (lines 153 and 298-379), material selects speed while `harvestTools` independently selects a divisor of 30 for a harvesting tool or 100 otherwise. Iron falls back to speed 1 even for a valid stone pick. The library rounds reciprocal progress up to whole 50 ms ticks. In JavaScript, `1 / (1 / 3 / 30)` is 90.00000000000001, hence 91 ticks versus 23 for coal. Efficiency also requires speed above 1. The existing formula handles effects, water, Aqua Affinity, airborne penalties and creative mode.

The 14 affected ore names in the test share the marker. Nether quartz and Nether gold already use the pickaxe material. The marker spans 93 blocks including obsidian and ancient debris. A global alias would affect unrelated blocks, tool choice and navigation costs (`brain/nav/movements.js`). Even an under-tier stone pick on diamond would estimate 3750 instead of 15000 ms while still failing harvest eligibility. Keep harvest checks independent of speed.

## From selection to completion

- In `brain/autopilot/skills.js`, `S.mine` checks for a suitable tool before approach and checks lava. `S.digBlock` applies protection, equipment, sight and optional final checks, awaits `bot.dig` with a 25 s stop watchdog, then reads the local block for air or a type change. Pickup is separate. `S.toolFor` also supplies pathfinder's harvest choice. `brain/motor/tooltier.js` prefers stone among eligible tools and rejects tools with fewer than three uses when given durability data. Autopilot passes no durability callback, so the default is 999. The separate `brain/mining/tools.js` checks remaining uses and minimum ore tier.
- The autopilot equip wrapper refreshes stale inventory, reselects by type, checks the hand and retries on mismatch. But `S.equipFor` catches equip failures and can return true without verifying the final hand. The stronger held-item check in `brain/motor/index.js` is outside this call path. Never assume the selected tool is held.
- In Mineflayer's `lib/plugins/digging.js`, `dig` samples `bot.digTime` once before looking. It uses the actual hand, hand and helmet enchantments, mode, eye-level water, grounding and effects. After looking it stops any active dig, starts the new one, schedules completion and listens for the target position.
- Inbound single and multi-block changes in `lib/plugins/blocks.js` update the world. A target update with type 0 before expiry clears the timer and swings, removes the listener, emits `diggingCompleted` with the new air block and resolves without the scheduled finish. Nonzero types and null unload updates are ignored. On expiry Mineflayer sends its normal finish, clears the target and applies state 0 locally via `_updateBlockState`. This can trigger the same event through Prismarine World. Resolution depends on that event. If it never arrives after target clearing, `stopDigging` has no active target to cancel.
- While active, stopping removes the listener, clears timers, cancels the dig, emits `diggingAborted` and rejects. Replacement digs and death can also stop it. The death handler first removes completion and abort listeners. In `brain/ledger/index.js`, an air transition can consume a dig intent, while the direct completion handler skips air. Ledger time and immediate local air therefore cannot distinguish a server update from local prediction or exclude later restoration.

## Validation before adoption

Prefer corrected versioned data verified against same-version vanilla pickaxe tags and tool rules. The instance experiment demonstrates library behavior, without establishing an official runtime patch API. If evaluating a temporary workaround, scope it to verified version, original material, named ores and a confirmed harvestable held pickaxe. Preserve the original block, harvest list and standard Mineflayer lifecycle. Leave unknown cases unchanged.

Repeat the differential with fresh registry data, wrong and missing tools, failed equips, hand changes, effects, enchantments, water and airborne states. Exercise early air, non-air, unload, replacement, cancellation and restoration in an isolated event harness. Before claiming throughput, a separately authorized controlled comparison would need independent server confirmation, stable block removal, actual drops and inventory gains, plus abort and rollback counts. This investigation used only installed code and offline estimates. It did not run those integration scenarios or measure gameplay.
