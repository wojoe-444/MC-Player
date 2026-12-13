# Iron deliveries after the coal runs out

Three coal covered the first three trips in every low-fuel run. The next
two ingots cost two whole logs. Converting one log into four planks at a
visible home table paid for two such trips. This mattered more than the
empty restock checks, which also occurred in runs that finished.

Each cell gives **verified ingots / picker turns**. Stop at the sixteenth
ingot or after 32 calls to `G.step()`. Every incomplete run ended with
two raw iron still in the bag and recorded as cargo. The same mission
spent three ingots on a pick, so the final bag held three fewer ingots
than the delivery total.

| Oak logs | Coal | Shield worn | 82d6991 | With conversion | Wood left after conversion run |
| ---: | ---: | --- | --- | --- | --- |
| 6 | 8 | yes | 16 / 20 | 16 / 20 | 6 logs |
| 2 | 8 | yes | 16 / 25 | 16 / 25 | 2 logs |
| 6 | 3 | yes | 12 / 32 | 16 / 20 | 3 logs, 2 planks |
| 2 | 3 | yes | 8 / 32 | 14 / 32 | none |
| 6 | 3 | no | 12 / 32 | 12 / 32 | none |

The last row keeps the existing survival priority. An eligible shield
blocks the extra craft even when the mission picker has held that step.
The two-log start still needs another fuel source for the last shipment.
The change adds up to three table batches inside existing smelt turns.
No elapsed-time improvement has been measured.

## Reproduce

```powershell
node --test --test-concurrency=1 test/worn-pick-prep.test.js
```

For the baseline I ran the same cycle fixture with the expedition and
skills modules from 82d6991 loaded in memory and recorded the totals
before the final expectations. Each run starts with two stone picks
(110 and 90 uses), stone tools, four bread, six sticks, twelve cobble,
twelve ladders, 48 torches, a table and a furnace. The picker, mission,
iron branch, tool selection, recipes, meal decision, smelt loop, cargo
accounting and daily ingot count run together. Every receipt checks
the increment, cleared cargo and daily total. Inventory, wear, cooldowns
and mission state persist between steps. Storage and seed chores start
on cooldown.

The synthetic world supplies an existing shaft and a new pair of exposed
ores after each receipt. It has no harvestable trees or stocked chests.
Movement, sight, digging, drops, equipment, consumption, recipe transfers,
inventory sync and furnace transfers are simulated. Hunger drops to 14
after receipts two and four. The clock advances 16 seconds between steps,
60 seconds on descent and ten seconds per furnace item. Unburnt fuel
returns to the bag and residual heat expires between trips. Daylight
stays fixed. This isolates fuel depletion from ore discovery, pathfinding,
network delays and night interruptions.

Only multi-item mission loads already selecting a log qualify. One visible,
reachable table batch can run with a spare slot and enough step time for
the full furnace wait. Project work stays on the ordinary path. A failed
turn leaves the existing cooldown and skips conversion on the next attempt.
Controls cover lost sight, changed cargo, hunger, combat, new fuel, project
restrictions, deadline, cancellation and phantom output. The ordinary
delivery check still requires both bag deltas at home.
