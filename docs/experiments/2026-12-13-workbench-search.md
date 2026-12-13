# Workbench searches across three deliveries

The outer craft wrapper checked for a nearby station even with no table to place.
Check the bag first after resync. Keep the live station lookup at recipe dispatch,
including after walking, and keep the existing placement, cleanup and retry paths.

Ran the same synthetic fixture with the condition in both orders against 2b959e8.
The assistant profile permits stone-tools and furnace. Each round picks both jobs
and returns to the origin. A deadline interrupts the first round between jobs.
The second refuses both furnace attempts and returns before picking again.
On the last furnace resync a carried table arrives beside the fixed table.

| Whole run | Original | Bag first |
| --- | ---: | ---: |
| Table findBlock calls including picker and contract | 59 | 47 |
| Inventory items calls | 384 | 392 |
| Walks including returns | 10 | 10 |
| Horizontal blocks | 89.23 | 89.23 |
| Recipe attempts / resyncs | 14 / 14 | 14 / 14 |

Both produced three each of stone pickaxe, axe, sword and furnace. Two sets
were unloaded. One remained with two cobblestone, one stick and the incoming
table. The no-dig station stayed in place with zero digs or placements.

The gain is twelve fewer local world queries at a cost of eight bag reads.
When carrying a table beside another table the check costs an extra bag read
and saves no search. No travel or elapsed-time improvement is claimed. The
fixture uses production goals, skills, recipes, navigation and physics with
synthetic block lookup, inventory, recipe execution and resync. It exercises
interruption between jobs only. It does not simulate network lag or mid-click
cancellation. No station state is retained across calls.

Run offline from the repository root in PowerShell.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 --test-name-pattern="tool and furnace" test/autopilot-movement-waste.test.js
```
