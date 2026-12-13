# Iron preparation across a bottom slab

Offline comparison against 025cf76 using the iron step, skills, Navigator, Mineflayer pathfinder and Prismarine physics. The synthetic stair starts at (-2.5,59,5.5) with home at (3,64,3). A stone slab at (1,62,5) leads to a clear, full-height landing at (2,63,5). Each call gets an 11 s step deadline, leaving at most 10 s for walking. The test stops at the shaft gate. No ingots were credited and no delivery rate was measured.

The former goal accepted the air above a bottom slab because the slab has a block bounding box. Grounded feet actually stop at Y62.5. The first navigation returned success but preparation rejected the landing. Two more searches found zero-length paths and timed out there. The new local preparation predicate rejects that endpoint while allowing the same movement across it. The next cell meets the original home checks.

| Support | Before, preparation advances and navigator ticks | After, preparation advances and navigator ticks |
| --- | --- | --- |
| Bottom slab then full landing | 0/3, 50 + 201 + 201 | 1/1, 58 |
| Top slab | 1/1, 53 | 1/1, 53 |
| Double slab | 1/1, 53 | 1/1, 53 |

Ticks count from nav.goto invocation to resolution at 50 ms per physics tick. The unsuccessful sequence used 22.6 simulated navigation seconds across three calls. The corrected walk used 2.9 s, eight ticks more than the first premature arrival. These exclude inventory waits, cooldowns and other step work. The first corrected iron step took 59 ticks overall. Results describe deterministic fixtures, not a live success probability.

In the side passage, a bottom slab at (0,62,6) alone gave zero false advances in two attempts. Clearing the neighboring feet and head cells in the fixture before attempt three allowed a grounded arrival at (1,63,6). The bot made no terrain edits. Existing sealed and magma controls also had zero advances in six attempts combined. The change adds no retries or permissions and leaves the grounded recheck, work zone, radius, deadlines, cargo return and mission accounting intact.

This explains a reachable route missed after a planner success. It does not explain the stationary empty noPath results in the 387c632 trace. There is no evidence of a slab there.

## Serial offline verification

148 tests passed.

~~~sh
node --test --test-concurrency=1 test/iron-home-preparation.test.js test/iron-home-obstruction.test.js test/autopilot.mission.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js
~~~

## Other surfaces and loaded return

Against 9cc2c3c, the same open stair with dirt path or farmland left feet at Y62.9375. Soul sand left them at Y62.875. All three produced the same timings below. The planner accepted (1,63,5), but the home check requires grounded Y63 or higher. Continuing to (2,64,4) succeeded on both legs.

These are **whole iron step ticks** at 50 ms each, unlike the navigation-only counts above. The serial probe gave each attempt an 11 s deadline and allowed 12 uncounted physics ticks to settle between attempts. It stopped on stage change or after three calls.

| Fixture | Before | After |
| --- | --- | --- |
| Preparation, each of three supports | 55 + 202 + 202, still preparing | 66, descend |
| Return with three new raw iron, each support | 54 + 202 + 202, still returning | 66, deliver |
| East-facing stairs, preparation | 61, descend | 61, descend |
| East-facing stairs, return | 55 + 1, deliver | 55 + 1, deliver |
| Dirt path with low ceiling blocking the exit, either leg | First call still pending at the 2,100-tick fixture cap | 55 + 2 + 2, no advance |

All four straight stair orientations supported preparation on the stair itself. On the east-facing return the first call ended airborne. After settling, the next call recognized home without a second walk. This behavior is unchanged. The blocked baseline is a censored observation. A [controlled-clock replay](OFFLINE-IRON-BLOCKED-PATH.md) explains the cap.

Only local preparation and nearby loaded approaches from below changed. Return keeps its three-block goal radius and skips the three supports and bottom slabs only at the minimum home height. The farmland fixture measured less than half a block of fall onto the crop bed. The simulation does not model server-side trampling. Inventory held five raw iron including two pre-existing items. Three remained cargo and zero ingots were credited. These fixtures measure navigation and stage changes only.

A follow-up loaded-return test also failed on a bottom slab, which the earlier fix covered only during preparation. Both legs now continue to the full-height landing in that fixture. The table above covers the original three supports.

177 tests passed serially with the following command.

~~~sh
node --test --test-concurrency=1 test/iron-home-preparation.test.js test/iron-home-obstruction.test.js test/iron-loaded-return.test.js test/autopilot.mission.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/nav.farmland.test.js test/fix-trample-farmland.test.js
~~~
