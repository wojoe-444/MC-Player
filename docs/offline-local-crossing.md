# Local crossing before detour reuse

## Preregistration on f857486

Freeze this section in Git before execution. New synthetic fixtures only. Leave #620 frozen. Test a single stationary observation before reuse, with no edits, exploration, jumping or sprinting. This tests a finite menu of level walks, never global reachability or wall identity.

Block indices, centered X/Z, feet Y64 on stone Y63. Start (0,0), goal (6,0). Wall X4, Z -5..5, Y64..66. Remembered detour walks laterally at X0 to Z -7, straight to X6, then laterally to goal. Local lanes follow the same pattern for Z in order 0,-1,+1,-2,+2. Omit zero legs. Check every traversed column including landing and return to goal.

Each row below is one scene unless mirrored. Omit the entire wall column at the specified gap except where noted. For mirrored rows use s = -1 and +1 separately (22 scenes total).

- Four controls with no gap. Original wall, extended to Z +12, wall shifted to X5, original wall with observation unloaded from X3 onward.
- Nine mirrored rows. Single gap s. Single gap 2s. Double gap s and 2s. Gap s with Y64 stone retained (headroom only). Gap s with missing floor at (4,s). Gap s with floor absent X5..6 at Z s (ledge). Gap s with magma floor at (5,s). Gap s with two-high stone at (2,s) (partial cover). Gap s with separate three-high stone at (5,s) (adjacent barrier).
- Additionally run two center gaps, fully loaded and observation unloaded from X5 onward (24 scenes including these two).

Observation from eye Y65.62 only. Cast straight rays up to eight blocks to floor top just inside, feet and head cell interiors near horizontal center, stopping on first non-air or unloaded cell. Treat edge ties conservatively. At most 5 x 11 x 3 rays. Visible opening means observed feet and head air in the same X4 lane cell column, irrespective of footing. A visible solid in body space or observed absent or hazardous support rules out that walk. Require observed air in both body cells and observed stone support throughout to clear. Pick first clear lane. Blocked requires all five ruled out. Otherwise unknown, defer the decision. Never infer air from a missed or truncated ray.

Independent reference runs all five lanes and the detour from fresh starts regardless of observation. Use test/nav.helpers makeSim physics, steering forward at waypoint centers, releasing within 0.16 horizontal blocks and coasting for 10 ticks at each stop. Require grounded within 0.4 at each stop. Fail on fall below Y64 (epsilon 0.001), magma under footprint, or 160 ticks per leg including coast. Record total movement ticks including stops, excluding initial settling. Reject invalid baseline if any detour fails. A saving is safe arrival at least 20% faster than that scene's detour. No claims about optimal paths or alternatives outside this controller.

Report visible-opening scenes with any saving through a visible lane, chosen savings per clear, unknown fraction overall and among saving scenes, false blocked (any safe local walk), and per-scene results. Reject if any unsafe clear, any false blocked, under 90% of clears save (zero clears fails), over 40% unknown overall, or fewer than half of all scenes with a saving get a saving choice (zero opportunities fails). Also reject any observation leak or failure to block either loaded unchanged wall. No threshold or fixture revisions after execution.

## Results after freeze 1a9e4b7

**Reject.** The observer deferred in 10/24 scenes (41.7%, limit 40%) and selected a saving in 1/8 opportunities (12.5%, minimum 50%). Seven of eight saving scenes were unknown. All six side-opening scenes offered faster walks but none got a clear decision. In particular, the final goal column behind the intact center of the wall is hidden from the starting eye even when a lane to the side is visible. The center-cut case independently demonstrates the cost of missing loaded evidence.

Of 17 scenes with visible body space at X4, 8 (47.1%) saved travel through at least one such lane. The nine failures were the shifted wall and both signs of hole, ledge, magma and adjacent barrier. The shifted wall counts because the registered opening measure samples the old plane, even when the next plane is solid. There were 13 blocked decisions, including both unchanged controls, zero false blocked and zero unsafe clears. The only clear saved 86 of 125 ticks (68.8%). One success gives little evidence about safety. The three unknowns without savings were unloaded and the two partial covers.

### Physics replay

Every detour took 125 ticks. Each sign in a paired row is a separate run with s equal to that sign's unit offset. All local lanes omitted in the last column timed out. A dash means none. The CLI prints all five outcomes in registered order, then the five lane states by initial.

|Scene|Visible lanes|Decision|Local outcomes other than timeout|
|---|---|---|---|
|original|–|blocked|–|
|extended|–|blocked|–|
|shifted|all five|blocked|–|
|unloaded|–|unknown|–|
|center|0|clear 0|0 in 39|
|center-cut|0|unknown|0 in 39|
|single -/+|s|unknown|s in 71|
|far -/+|2s|unknown|2s in 79|
|double -/+|s, 2s|unknown|s in 71, 2s in 79|
|head -/+|–|blocked|–|
|hole -/+|s|blocked|s fell|
|ledge -/+|s|blocked|s fell|
|magma -/+|s|blocked|s contacted magma|
|cover -/+|–|unknown|–|
|adjacent -/+|s|blocked|–|

Run from the repository root in PowerShell with Node 22.23.5.

~~~powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/local-crossing.js
node --test --test-concurrency=1 test/offline.local-crossing.test.js
~~~

The observer uses full cubes and air only, with a conservative stop at simultaneous voxel boundaries. The verifier sees complete geometry even in unloaded controls. Magma contact is a footprint veto sampled each tick, not simulated health loss. The leakage test guards every read beyond a solid or unloaded plane and checks range and edge ties separately from numerical scoring. Its initial assertion incorrectly expected every oblique lane to be ruled out by a nearby plane. A nearer block in that plane can hide the targeted cell. The test now checks the central lane and overall abstention separately. No experiment code or gate changed after execution.

These are deliberately paired challenges with repeated geometry, not independent estimates of field frequency. The reusable lesson is to measure how often the observer can justify a decision on the opportunities the independent executor actually finds. Scoring only the one chosen route would hide nearly all missed savings.
