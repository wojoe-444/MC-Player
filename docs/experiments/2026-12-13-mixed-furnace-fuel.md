# One furnace visit for mixed fuel

On 4caba58, one coal takes priority over two charcoal for 12 raw iron.
After eight ingots the furnace runs dry. The smelt loop waits until
142 seconds, collects eight ingots and returns four raw iron. A second
ordinary iron-smelt step spends 40 more seconds finishing them.

For an empty fuel slot and 9–14 items with exactly one spendable coal and at least two spendable
charcoal, choose charcoal after the existing spare-tool check. At 15 items
the nominal wait reaches the watchdog's 150-second furnace threshold, so
larger loads retain the previous policy. Lag can still interrupt a load.
An occupied fuel slot retains the original policy. A test with one coal already in the furnace completes 12 ingots with one more coal and leaves both charcoal in inventory.
Expedition deliveries request at most six items.

## Offline replay

Run the following in PowerShell. For the baseline run the same tests with
the parent version of brain/autopilot/skills.js.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 --test-name-pattern='mixed fuel:|torch reserve' test/fix-flag-custom-shaft-round-trip.test.js
```

With missions off, each cycle crafts four torches from the remaining fuel,
uses four torches and receives 12 raw iron, one coal and two charcoal.
The fixture runs eligible iron-smelt steps and allows residual heat to
expire between cycles.

| Three cycles | 4caba58 | With change |
| --- | ---: | ---: |
| Furnace opens and closes (pairs) | 6 | 3 |
| Simulated seconds inside smelt steps | 546 | 360 |
| Ingots in inventory | 36 | 36 |
| Fuel items burned | 6 | 6 |
| Torches crafted | 12 | 12 |

The fixture runs the production steps, recipes, fuel planner and skill
contract. It simulates pickups, charcoal replenishment, torch use, clicks,
clock and furnace ticks. It measures no reduction in mining or charcoal
production. It leaves one coal instead of one charcoal on the last cycle.
Travel, scheduler delays and the frequency of this inventory mix in play
are unknown.
