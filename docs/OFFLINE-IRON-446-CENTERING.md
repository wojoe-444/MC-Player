# Floor iron, from tunnel arrival to a checked ingot

Two fresh dev-01 trials for #446 on 2026-12-12 UTC. Base 945e85d, following [the first floor experiment](OFFLINE-IRON-446-FLOOR.md). Local development only. No acceptance claim.

**The second trial verified one floor pickup, return to the original stance, surface return and checked delivery.** Both trials reached the cut already centered. Neither demonstrates the benefit of correcting a loose arrival in gameplay. The first trial failed the immediate return despite passing the judge and later smelting the drop.

## What changed and what the tests caught

The tunnel accepts horizontal distance under 0.45. The floor cut still requires grounded feet within 0.01 vertically and absolute offsets under 0.19 on both axes. The original routine declined all three simulated arrivals. They began at longitudinal offsets -0.23, -0.40 and +0.25 with velocities 0, +0.067 and +0.03 blocks per tick and a lateral offset of 0.14. In the second case stopping for 250 ms left -0.235 longitudinally.

Only the opt-in ladder expedition can correct a settled, grounded arrival on the current intact cell. The first failure must be horizontal precision alone. One approach toward the center uses sneak and forward for at most eight 50 ms waits. The controller checks the route, enclosure, scope, sight and tool eligibility, releases controls even on abort, settles and checks again before digging. The held tool and stance are checked again after equipping. A deferral ends the branch. There is no positioning goal on the target before the cut. A missing tread or wrong level stops re-entry even without saved history.

After a confirmed cut the controller can walk into the enclosed step and jump back without pathfinding or additional excavation. Each crossing allows up to 24 control iterations and rechecks the two-cell corridor. The existing 24-branch history stores fixed decision snapshots with unrounded signed offsets from the original stance center, ground state and horizontal velocity. A phase can be absent if skipped. Interrupted calls may leave no branch record. The controller samples between waits and cannot guarantee the world will stay unchanged during a tick.

Tests use prismarine-physics for Minecraft 1.21.6 against full blocks with a two-high tunnel and a one-block recess. Dig and inventory effects are simulated. Releasing forward too late left the first simulated landing 0.193 blocks off center. Earlier release fixed that without widening the stance. The first trial then exposed a second problem. From 1.20 blocks along the branch, the immediate jump in the mirrored westbound simulation rose only 0.20 blocks and ended against the ledge one block down. This reproduced the recorded endpoint. The actual jump apex was not logged. Approaching the lip before jumping worked on all four simulated headings. This was the reason for the second and final trial.

## What reached home

Times below are seconds from the start of sampling. Each candidate's first and only iron dig before the first checked smelt was the exposed floor at (2,47,3), approached west from (3,48,3). Both recorded a one-unit raw increase during the floor routine. Each first checked smelt consumed one raw and one coal and gained one ingot. The active mission checkpoint read delivered 1 and cargo 0 after that smelt in both trials. Final history replaces this checkpoint on failure, so the persisted checked outcome is important.

| Run | First raw | Loaded at Y64 | Immediate return | First checked smelt UTC | Later ordinary cuts / checked ingots | Judge |
| --- | ---: | ---: | --- | --- | ---: | --- |
| Retained 115232 | 629.5 | 669.2 | Both floor targets deferred | 12:04:13, ordinary | 2 / 2 total | Pass |
| 124407 | 328.5 | 337.6 | Failed | 12:50:06.193, floor | 6 / 6 | Pass |
| 125923 | 282.6 | 291.6 | Verified | 13:04:35.453, floor | 4 / 4 | Pass |

- **124407** arrived grounded at x offset +0.012909, with zero horizontal velocity. After cutting, it landed at offsets (-1.20, -1, 0) and ended the local attempt at (-0.80, -1, 0). The expedition exited later. The first loaded sample was already back at (3.51,48,3.50). This later recovery cannot certify the local controller. The checked floor receipt is c-mxkews6t-16. Six later digs at Y40 and Y42 produced six raw, last sampled loaded at Y63.78 at 733.7 s, and a separate checked gain of six at 12:57:31.672.
- **125923** arrived grounded at +0.012678 x, also stationary. It landed at the same far wall, jumped at (-0.80, -1, 0), then settled at (-0.164505, 0, approximately 0) grounded with zero horizontal velocity. The event recorded back true and recovered. The checked floor receipt is c-mxkfff57-v. Four later Y42 digs produced four raw, sampled at Y64 at 689.1 s, then a separate checked gain of four at 13:11:42.834.

The later ordinary smelts were outside the failed missions. No ordinary ore contributes to either floor receipt. The retained trial had two ordinary Y32 digs and no floor pickup. Timing varied, including preparation. These are different candidates on one development world, with no estimate of reliability or causal time saving.

## A safe stop still wasted retries

Both missions failed after six runs without progress, short of 16 ingots. Both logged two length completions, one floor cut and seven stops at the same discontinuity, each seven cells into the west branch. The other visible floor positions (1,47,3) and (2,47,4) had no side approach and no ledger cut. The movement guard kept the later tunnel walks out of the recess. The selector kept preferring the short branch because only a full corridor counted as worked. Run 124407 failed at 12:52:10 UTC after 11 mission runs, one interruption and two displacements. Run 125923 failed at 13:06:52 after 10 runs, one interruption and one displacement.

**Separate test-only evidence for the planner change.** Local commit 8889dacaa6c84fca572c6c27c7f7f0a7a4503c2d excludes a recorded cut at that shaft and level from both fresh and fallback heading selection, including an unverified return. The physical check still applies if the bounded record disappears. Two regression cases chose the cut heading before the change. The final focused suite passed 125 tests with zero skips. Neither trial includes this change. Its effect on gameplay and the no-progress failure remains unverified. No third run.

Both candidates had minimum sampled health 20, zero deaths, zero standing pillars, zero gate blocks and three logged torch-spacing violations. Each had flag weight 2, one surface-block flag during shelter and one repeated-failure flag for five timeouts ending at wood-stock. Elapsed samples spanned 903 and 902 seconds. Runs were serial from 12:44:06 to 13:14:36 UTC, without skips, aborts, fixture or infrastructure errors. No matching run child or bed lock remained at inspection.

## Reproduction and evidence

Both runs used the normal serial lock, resource and closed-client guards, isolated localhost, 900 s, fresh and kept, no cache. Dev-01 flat seed 1082, condition 4a639f1ea4907015, bed e3c6f82de4, Ozo b7b67a868b2a, Minecraft 1.21.6, Mineflayer 4.39.0, Node 22.23.5 and OpenJDK 21.0.7. No judge, guard, budget, live profile or fixture changes. No live play, paid calls, held-out trials or deployment.

| Candidate | Run suffix | Run key | Focused tests before freeze |
| --- | --- | --- | ---: |
| 110975e532a51ae78791d86f8b28bffa5a6581db | 124407 | 7b312ccdac1fee17 | 116 |
| 6204d77111b5de748f5ae9607e81ff20c8f34cfe | 125923 | a4142b418c4dec43 | 123 |

Use ~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-<suffix>/ and the corresponding ~/.mc-player-offline/baselines/<first-nine-commit-characters>-*.json. Compare manifest.json, result.json, flags.jsonl and samples.jsonl. Match bot/brain/state/autopilot-state.json ironViews[].floor and ores with bot-shared/ledger/*/OzoOffline.jsonl dig coordinates. Inspect bot/brain/state/journal/*.jsonl checked smelt outcomes, autopilot-missions.json and gate-log.json. The ledger can include ordinary mining after the mission ends. The judge checks a loaded return and survival but does not require a precise local landing or smelt.

The following commands document one run from a checkout of either frozen candidate with the game closed.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
node --test test/floor-iron.test.js test/autopilot.mission.picker.test.js test/autopilot.mission.test.js test/autopilot.retry.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/fix-step-iron.test.js
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$sha = git rev-parse HEAD
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~
