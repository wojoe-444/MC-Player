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

## Reproduce offline

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 --test-name-pattern='sparse iron' test/worn-pick-prep.test.js
```

For the comparison load the plan module from `git show 566a540:brain/autopilot/plan.js`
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
