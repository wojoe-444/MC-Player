# Surface drift during iron descent (#446)

On base 4ebeadf the controller can walk straight across a ladder opening during one delayed correction, or coast off before correcting. Capping forward input at one physics tick and responding to outward momentum reached the actual Y32 foot in 288/288 synthetic cases versus 232/288 before. This is local controller evidence only. Issue #446 remains open.

## Retained observations and counterexamples

Read ironAccess in ~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-210013/bot/brain/state/autopilot-state.json from the [development hour](OFFLINE-IRON-3205B74-HOUR.md). Times are access starts in UTC on December 12. All five entries were at Y64 in column (10,3), east backing. All five ended west at Y64, feet in air. Cached, requested and registered bottom were Y32 with a ladder, no pending repair or legacy gap. The intervening success ended on that ladder. The last two columns are simulations, not additional observations.

| UTC | Entry X,Z | Observed end X,Z | Baseline end X,Z at Y64 | Patched end X,Z at Y32 |
| --- | --- | --- | --- | --- |
| 21:23:04 | 10.873,3.492 | 9.801,3.505 | 9.748,3.505 | 10.454,3.494 |
| 21:25:14 | 10.878,3.451 | 9.811,3.554 | 9.765,3.605 | 10.462,3.477 |
| 21:30:50 | 10.197,3.495 | 9.962,3.495 | 9.962,3.495 | 10.512,3.499 |
| 21:51:03 | 10.877,3.540 | 9.808,3.459 | 9.760,3.413 | 10.460,3.519 |
| 21:53:55 | 10.873,3.500 | 9.800,3.500 | 9.747,3.500 | 10.454,3.500 |

Four plate-side examples assume initial X velocity -0.07 blocks/tick and five physics steps per powered wait. After coasting, the old controller waits 500 ms for evidence of a stall, then holds forward through the entire batch. The west-edge example assumes -0.115 and one tick per wait. It exits with zero powered ticks on baseline. The 21:28:23 control entered at (10.732,64,3.541) and reached (10.300,32,3.501). With -0.11 and one tick both versions reach (10.330,32,3.541) without a correction. Velocities and delays were selected to exhibit failure modes. Neither was saved in the snapshots. Similar endpoints cannot identify the actual sequence.

## Independent parameter sweep

Each batch size covers four cardinal backing walls, transverse offsets -0.24, 0 and +0.24, longitudinal velocities 0 and -0.11, and offsets toward the backing of 0.014, 0.375 and 1.1 from centre. The last starts outside and exercises enterTop from a simulated completed walk. Transverse velocity is -0.2 times transverse offset. These vary approach angle while looking toward the opening. Six-tick cases also pause physics for the first two waits. Each trial runs the real controller against Prismarine collision shapes, gravity and inertia, checking the floored final position and ladder block.

| Physics ticks per powered wait | 4ebeadf | Patched |
| --- | --- | --- |
| 1 | 72/72 | 72/72 |
| 2 | 72/72 | 72/72 |
| 4 | 48/72 | 72/72 |
| 6 | 40/72 | 72/72 |

The patch releases its keys on the first physicsTick or in cleanup if interrupted or paused. It coasts toward a point 0.1 blocks away from the backing relative to centre and uses sneak for small corrections. Approach and surface adjustment each allow at most 16 pulses, 50 iterations and 2.5 seconds of scheduled work. Adjustment uses the existing ride deadline. An outstanding asynchronous operation can overrun a deadline. No extra walk, excavation, repair or fallback is added. The mission still verifies actual column, foot level, registry and rung. A lost column ends the adjustment.

Separate controls exercise paused physics, short deadlines, interrupted waits, movement handoff, combat, breath, safety, hostiles, unsafe hand, changed context, changed terrain, hazards, bad walk arrival and a dangerous approach. The guard conservatively declines elevated approaches, missing data and busy controls. Local guards cannot stop gravity or guarantee exclusive control if another writer changes the same key between checks.

## Reproduction

Use Node 22.23.5, prismarine-physics 1.11.1, prismarine-block 1.23.0 and minecraft-data 3.117.0 for Minecraft 1.21.6. In a clean 4ebeadf checkout with only test/ladder-surface.test.js copied in, run the first two tests with the name filter below. Both fail on baseline. Run the full command on the patch. All 120 passed, zero skipped.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-name-pattern='five retained|rotated approaches' test/ladder-surface.test.js
node --test test/ladder-surface.test.js test/fix-flag-custom-shaft-round-trip.test.js test/fix-flag-jumping.test.js test/fix-flag-custom-ladder-shuttle.test.js test/floor-iron.test.js test/fix-step-iron.test.js
~~~

The fixture uses an isolated straight stone shaft, synthetic clock, immediate look, simulated walk result and client ticks. It omits server corrections, asynchronous chunk updates, active mobs and real navigation. No server, bed, live or held-out data, paid services, deployment or judge changes. No inference about mission success, delivery, time saved or rollout safety. The general lesson is to test delayed actuation and residual velocity separately. A fixed sleep does not bound the number of simulation steps that consume a control.
