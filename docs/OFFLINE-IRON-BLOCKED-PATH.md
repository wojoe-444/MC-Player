# Blocked dirt path and the iron step clock

The 2,100-tick cap came from mixing simulated physics with a wall-clock inventory wait. Both old walks finished well inside the navigation budget. No Navigator deadline change was needed.

## Replay

I used the synthetic stair in `test/iron-home-preparation.test.js` at 6a5ee21, substituting only `git show 9cc2c3c:brain/autopilot/expedition.js` in memory. Dirt path at (1,62,5) and stone at Y65 across X0–2 and Z4–6 blocked the exit. Each leg started fresh with an 11 s step deadline and at most 10 s for walking.

With the original clocks both first calls were still pending at 2,100 ticks. The runs took 632 and 526 ms of wall time **including** the approach. In another run preparation finished at tick 1,953. The harness advances physics and pathfinder time every tick, but yielding with setImmediate does not advance a Node timeout by 50 ms.

Advancing Date and setTimeout by 50 ms per physics tick produced the same sequence on preparation and loaded return.

1. At whole-step tick 54 Navigator had released the walk and reported success (2.6 s of navigation). Its arrival check allows the cell one above floored feet. At Y62.9375 that cell met the old goal.
2. The goto skill contract checked the actual floored position, recorded a mismatch and awaited the inventory resync in skills.js. The empty crafting grid required only the initial 500 ms timer. Replacing S.wait alone cannot drive it.
3. At tick 64 the contract still saw a false success. The iron step refused to advance. The committed control uses the ordinary three-block GoalNear to exercise this sequence without loading historical code.

## Current reachability

At 6a5ee21 the iron goals already exclude the low dirt path. Mud still reproduced the same discrepancy at grounded Y62.875 on both blocked legs (64 ticks each). With an open exit, preparation stopped after 55 ticks and return after 54, neither advancing. Return was still airborne when checked.

Adding mud to the existing low-floor predicate lets both open walks reach Y64 in 66 ticks. Both blocked walks report no path in 55 ticks on the first call and stay in their original stage across three calls. Each call issues one walk. Loaded fixtures retain three cargo out of five raw iron and credit zero deliveries. The change leaves movement permissions, retries, cancellation and ownership unchanged. These are offline step measurements only.

## Serial verification

96 tests passed with Node 22.23.5.

~~~sh
node --test --test-concurrency=1 test/iron-home-preparation.test.js test/iron-home-obstruction.test.js test/iron-loaded-return.test.js test/nav.ladder-cancellation.test.js test/skillcontract.test.js
~~~
