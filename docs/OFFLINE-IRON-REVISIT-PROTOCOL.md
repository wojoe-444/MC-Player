# Iron expedition revisit protocol on 15268a0

Freeze the code and this plan together before play. Compare one hour descriptively with [the previous search hour](OFFLINE-IRON-6C41EB6-HOUR.md), which delivered nine of sixteen in one expedition with weighted flags of 15. Success requires at least 16 newly delivered ingots **within a single mission**. Keep the unchanged scenario verdict separate. No rerolls, tuning, guard overrides, held-out trials, deployment or paid calls. One stochastic development run cannot show reliability.

## Intervention

Set AUTOPILOT_IRON_REVISIT=1 in addition to AUTOPILOT_IRON_SEARCH=1, AUTOPILOT_MISSIONS=1 and AUTOPILOT_RETRY=shadow. Unset the revisit switch to revert. The manifest records it. No change to the judge, mission progress rules, or time or run budgets.

Start only at the verified bottom of an intact shaft owned by this bot. The last 24 branch records may suggest a level 4 to 16 blocks higher, with both sighted iron and a pickup in the past 30 minutes. A pickup supports that branch, without identifying the block that dropped the ore. Exclude interrupted or hazardous lines recorded with reasons other than stop or length, and floor cuts. Seek a previously visible side face 4 to 12 steps along an existing corridor, skipping likely mined openings. Rank by pickup count capped at three, discounted linearly by age and divided by one plus distance to observed ore over six. Subtract the vertical rise and both prefix walks divided together by 80. Require positive value. Only one attempt per new bottom and per side of a given corridor, up to four per shaft in the retained 24 attempts. Charge before moving.

Require at least three minutes left to start and to continue digging, an adequate kit, safe health, food, daylight for far mines, slots, and no nearby hostiles. Recheck the registered shaft, rungs, supports, open headroom, stable floor, rooms, danger and zone exclusions and path. Ride without repair. Step off onto existing ground, verify physical arrival and walk to the fork without digging. Try at most 12 perpendicular steps through fresh rock. Only cut sighted reachable natural blocks with rechecked protection and footing. Leave the floor alone. Retrace to the same side landing and physically reenter the ladder. Return loaded via the ordinary shipment route or descend to the unchanged bottom. Interrupted side work can retrace without resuming the cuts. An attempt consumes its own ordinary iron step. No new progress credit.

## Trial and measurement

After the scheduled slot, check the ordinary bed lock and leave a full hour clear before the next slot. Wait up to 120 minutes only for a verified scheduled suite. Use the normal closed-client and resource guard throughout. Yield to live play. Run once with the frozen SHA.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$env:AUTOPILOT_IRON_SEARCH = '1'
$env:AUTOPILOT_IRON_REVISIT = '1'
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --scale 4 --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~

An independent observer polls only this new run's saved state every two seconds and retains changes and periodic observations. Capture the play clock from the runner. At 15, 30, 45 and 60 minutes take the latest saved observation and server sample at or before the boundary. Reconcile loaded returns, checked home smelts with matching raw loss and ingot gain, and delivery counter changes by root. Carry forward verified totals after closure. Separate later conversions. Report missing evidence, attempts, landings, old walks, new cuts, distinct visible positions, pickups, failures, charged time, guard and judge results, deaths, pillars, stalls, weighted flags and regressions. Record identities and artifacts. Physics tests cover the ladder crossings in three directions with corridor navigation stubbed. The targeted Node suite passed 279 tests before play.
