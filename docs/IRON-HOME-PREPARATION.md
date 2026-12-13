# Iron preparation below the shelter

The first mission failed before shaft selection. This change addresses two reproducible ways home preparation can fail when an exit exists. **The saved run does not establish that either caused the historical stall.** A genuinely blocked stair still fails.

## Evidence and limits

I used the [abort report](OFFLINE-IRON-B26803F-ABORT.md) at 8f96f38 and targeted read-only records from the kept offline run iron-shaft-round-trip-20261213-070012. The implementation baseline was main at 9859252 (same production code as 4fa7ad8). No server, gameplay, live state or other run was used.

* The saved autopilot home is (3,64,3). The step log puts the first three iron starts at (-3,59,5) at 07:06:53.889, 07:08:46.097 and 07:09:02.682 UTC. The first followed shelter. The preceding shelter walk from (-8,54,5) gained five blocks, then stopped short.
* The journal targets (3,64,3) with a 90-second allowance each time. Checked goto outcomes at 07:06:54.872, 07:08:46.898 and 07:09:03.378 report 974, 789 and 690 ms, walked distances 0.2, 0.2 and 0, and no arrival. The client flags include grouped noPath events, including an iron event. They do not give a per-search obstacle map. The root closed at zero after the third failure. No shaft return, descent or iron yield was tested by that root.
* At Z5 the ledger records removal of the X1 shelter wall at Y65 and Y64, then descending cuts from (1,63,5) through (-3,59,5) to (-8,54,5), including headroom, and a torch at (-4,58,5). There is no recorded replacement sealing that opening before root closure. The ledger is a history of edits, not a full collision snapshot. Neither a particular blockage nor bad retry timing follows from these records.

## Reproduction

The focused test runs the production iron step, mission, skills, Navigator, mineflayer-pathfinder and prismarine physics in the offline voxel rig. It models solid terrain around the ledger cuts and stops subsequent shaft selection by treating the ground as established. The next gate must therefore fail explicitly even after a successful walk. That isolates preparation from crafting and excavation.

* On the unobstructed reconstruction the old three-block goal can reach (1,63,5), exactly three blocks from home. The navigator reported success at roughly Y63.024 while airborne. The original iron step failed its immediate grounded check. This reproduces a timing error, but the simulated ascent differs from the negligible movement in the journal.
* A hypothetical turn into (0,63,6) leaves a safe landing inside the eight-block arrival limit but outside the old goal. Three production path searches for the old goal return noPath. The revised step walks there and is grounded before advancing. The turn is a test condition only.
* With the next stair sealed, the original step failed three times at preparation. Its generic same-height midpoint fallback produced nine navigator calls over the three attempts. The revised step still fails three times, with three calls. A magma landing likewise leaves the shipment at prepare with zero credit. No repeated failure is converted to progress.

## Change and checks

Only the pre-shaft walk from below home within 12 blocks uses the local goal. Its radius of six leaves room for the bot's position within a cell. The endpoint must be within one level of home, inside the existing zone policy, with loaded air at feet and head and solid support outside navigation's hard avoidance list. The production navigator chooses the route. Digging, escalation, the generic halfway hop and automatic ladder work are disabled for this walk. The existing walk allowance bounds a final wait of at most ten 50 ms intervals for landing. A successful walk, a fresh endpoint check and the original grounded, distance, height and off-ladder checks are required. There are no mission budget, credit, loaded return or permission changes.

Run serially from the repository with the installed dependencies on NODE_PATH.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/iron-home-preparation.test.js test/fix-flag-custom-shaft-round-trip.test.js test/review-iron-retreat-liveness.test.js test/pickup-navigation.test.js
~~~

The tests also cover work-zone refusal, insufficient time, false success, continued airborne state, interrupted movement and changed landing blocks. This is offline regression coverage only. It supplies no evidence of better expedition yield or of escape from a sealed tunnel.
Serial result on this change was 116 passed, 0 failed.
