# Sparse iron and the last walk to the ladder

At 566a540 the bot cut eight extra shaft cells after collecting the only
ore on two branches. Inventory updated during the walk back from the
second branch. The extra iron ruled out the four-block spacing for dry
samples, but the default search did not check cargo until after the
eight-block extension. Adaptive search already checked after walking.

The default expedition now checks the task and shipment after the walk,
then uses ordinary pickup accounting before extending. Loaded trips take
the existing exit and delivery path. No change to heading selection,
mission charges, scoring, or the two inventory deltas required for credit.

## One ore beside the twelfth west cell

Start with one unrelated raw iron. Walk 12 south and back, then 12 west
and back. Both loaded runs smelted just one new ingot on picker turn
three. Horizontal travel was 48 blocks in each case.

| Inventory update | Version | Pick uses | Ladders spent | Blocks climbed | Verified ingots |
| --- | --- | ---: | ---: | ---: | ---: |
| At the cut | Both | 49 | 0 | 24 | 1 |
| On the walk back | 566a540 | 57 | 8 | 32 | 1 |
| On the walk back | With check | 49 | 0 | 24 | 1 |

A lost drop still allowed a four-block extension and earned zero through
turn two. Missing furnace output earned zero through turn three. A
foreign dig, aborted mission or replacement task during the walk prevented
extension and delivery. On the baseline even the aborted mission dug
eight blocks. These controls end at the decision under test.

## Three branches with a blocked extension

Four fixed ores produced shipments of one, two and one at distances
11 south, 8 west and 10 north. Through 12 turns both versions made four
descents, three climbs, 154 horizontal block moves and 76 cuts. Magma
two cells below the foot stopped both extension attempts. The fourth
full-length pass repeated the completed south corridor. Skipping it on
history alone could miss newly accessible ore or a previously missed
drop. This experiment establishes no safe replacement for that pass.

## Seven ladders and a late drop during ascent

At 2a18dec the picker could send the bot down with seven ladders.
The completed shaft only requires eight in advance when two misses
are already recorded. Here both misses occur on that descent. The
shortage branch calls `LD.up` before the extension walk checked in
#721. From the twelfth west cell, the climb itself requests the walk
back to the foot. The single drop appears during that request.

Both runs started with one unrelated raw iron and used 49 cuts through
turn two. On the old plan, the shortage charged a failure and reset the
shipment to prepare despite two raw iron in inventory. On turn three
the bot crafted ladders, set its baseline to two, descended again and
extended to y32. The new plan recorded the gain after the successful
climb and the picker chose iron-smelt on turn three.

| Through turn three | Descents | Cuts | Extension depth | Verified ingots |
| --- | ---: | ---: | ---: | ---: |
| 2a18dec | 2 | 81 | 8 | 0 |
| With ascent check | 1 | 49 | 0 | 1 |

Both walks to the foot retain the 20-second cap with digging and
escalation disabled. A landing outside home leaves cargo in return
for the picker. Injury with food selects eat first. A foreign dig
opens no extension. Losing the drop or failing the ascent still charges
one shortage failure, even when a blocked climber has gained raw iron.
The latter case remains unresolved. Cancellation, task replacement and
timeout prevent pickup accounting. A denied smelt, missing input debit
or missing output earns zero.

The shortage fixture runs the real ascent controller and repair checks
on an intact synthetic column. It simulates the ride and landing one
block beside the entry at y65. It cannot establish how often a late
drop occurs or whether the extra descent would have found more ore
on a different map. To compare, load the plan from 2a18dec and inspect
the late case before its assertions.

## Reproduce offline

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 --test-name-pattern='sparse iron|sparse shortage' test/worn-pick-prep.test.js
```

For the original walk comparison load the plan module from `git show 566a540:brain/autopilot/plan.js`
in place of the current module in memory and inspect costs before the
new assertions. The fixture uses the cycle picker, mission, tunnel,
cell clearing, tool selection, ladder extension and furnace accounting.
It fixes daylight and disables adaptive search. Only adjacent side faces
are visible underground. Cuts persist, wear one tool use and charge the
block library's dig time. Model costs are 300 ms per horizontal block plus
the tunnel loop's waits, 15 seconds down, 750 ms per block up, 250 ms
per placement and 750 ms per ore pickup attempt. Stone drops enter the
bag immediately. Movement, placement, inventory updates and furnace
transfers are simulated. This does not measure server timing, drop delay
frequency, pathfinding, or a sustained increase in ingots per hour.
