# Keep one furnace load during iron preparation

On 62d80f5, the iron mission requires 12 torches for departure. The torches step becomes eligible below 24 and continues crafting up to 64. It can spend the last coal after both thresholds are satisfied. During delivery the fuel planner then returns null, so mission steering picks wood-stock and iron-smelt is ineligible.

The change stops this optional top-up only during shipment preparation, once there are at least 24 torches and exactly one coal or charcoal in total. Each recipe still goes through the normal craft contract. The loop reads the current inventory and mission again after each craft. Bulk requests were avoided because the live recipe lookup tests one recipe at a time and mixed fuels can require different recipes.

## Offline replay

Run from the repository root in PowerShell.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 --test-name-pattern='torch reserve' test/fix-flag-custom-shaft-round-trip.test.js
```

For the baseline, use the same test file with the parent version of brain/autopilot/plan.js in a disposable checkout. The repeat test intentionally fails on the measured tuple before smelting.

The fixture starts with four ingots credited on a previous trip, two unrelated raw iron, eight torches, eight sticks, five coal, no timber and restock on cooldown. G.pick selects torches. The test checks iron eligibility, injects four new raw iron through shipment pickup and exit, then calls G.pick again and runs the selected step.

| Observed work | 62d80f5 | With reserve |
| --- | ---: | ---: |
| Torch crafts | 5 | 4 |
| Torches carried | 28 | 24 |
| Coal carried | 0 | 1 |
| Next pick | wood-stock | iron-smelt |
| Failed wood runs | 1 | 0 |

The patched run opens the simulated furnace once, consumes one coal, credits four ingots and leaves both baseline raw iron. Controls cover scarce and abundant fuel, mixed variants, charcoal alone and disabling the mission during a craft. The five serial suites covering the shaft round trip, torches, mission picker, restock picks and iron inventory sync passed all 140 tests.

The picker, recipe planning, smelt loop and shipment accounting run offline. Inventory clicks, mining gain, world, furnace ticks and clock are simulated. No trees are available. This measures one avoided failed step and one craft, without estimating walking time or field frequency. It trades four optional torches for one fuel item. Other actions can still spend that fuel, and a trip starting short of torches can still consume the last coal. Ordinary wood stocking remains eligible.
