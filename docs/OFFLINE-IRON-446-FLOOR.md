# Floor iron experiment for #446

## Protocol before gameplay

Base a276f98. Retained #534 dev-01 111513 saw two adjacent floor blocks at (2,47,3) and (1,47,3) on the west branch from (10,48,3). The normal shaft filter excludes both below foot height. The later two digs were ordinary finds on another level.

Keep that filter. Only in the opt-in ladder mission, inspect the exposed next floor after clearing the tunnel and before walking onto it. From a stationary adjacent stance, require direct sight, legal harvest, a known dry enclosed one-step recess and an intact straight walk to the registered ladder. End the branch on a cut. Collect from the step if necessary and confirm return to the original stance. No further excavation for access or exit. The step must be traversable even on interruption. Defer and record failures. Hypothesis is earlier verified delivery on some floor exposures, with no guarantee of seeing the same blocks or reaching a second one.

Freeze one local commit after focused tests. Run fresh kept guarded iron-shaft-round-trip once each on dev-01, dev-03, dev-02 in order with #534 settings (missions 1, retry shadow, 900 seconds). No tuning. Compare retained 111513, 105958, 113029 by distinct visible floor and ordinary iron, reason for deferral, actual cuts, pickup and return, verified smelt credit, judge, stalls, flags and safety outcomes. Record interrupted or skipped trials separately. No acceptance or rollout inference.

## Results on 2026-12-12 UTC

**Zero of two observed floor targets recovered.** All six credited ingots came from ordinary finds. Both passes and the failure matched [the retained runs](OFFLINE-IRON-446-FRESH-LEVELS.md). No trial completed the 16-ingot mission. This experiment provides no gameplay evidence of a successful floor cut, safe step return or delivery gain.

Frozen candidate 3e07ee4b1e806877fff86e8d3c5cc9706512acb1 against retained 4135ddab7a18f57661e34494133d9ce4f51b4b25. Prefix each ID with iron-shaft-round-trip-20261212-. Floor and other columns count distinct visible iron positions followed by ledger cuts. Returns count loads. Credit counts checked ingots.

| World and run | Judge | Floor seen / cut | Other seen / cut | Raw | Returns | Credit | First raw, s | Flag weight | Torch gate violations |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| dev-01 retained 111513 | Pass | 2 / 0 | 2 / 2 | 2 | 1 | 2 | 598.7 | 6 | 7 |
| dev-01 115232 | Pass | 2 / 0 | 2 / 2 | 2 | 1 | 2 | 629.5 | 2 | 7 |
| dev-03 retained 105958 | Pass | 0 / 0 | 4 / 4 | 4 | 2 | 4 | 504.2 | 4 | 3 |
| dev-03 120746 | Pass | 0 / 0 | 4 / 4 | 4 | 2 | 4 | 488.8 | 2 | 6 |
| dev-02 retained 113029 | Fail | 0 / 0 | 0 / 0 | 0 | 0 | 0 | - | 2 | 4 |
| dev-02 122300 | Fail | 0 / 0 | 0 / 0 | 0 | 0 | 0 | - | 2 | 4 |

### What happened

- **Dev-01** spent 592 s on iron versus 573 s retained. Preparation initially had 15 of 50 ladders. The Y48 west branch logged both original positions with reason stance before any floor dig attempt. The walk loop accepts a horizontal distance under 0.45 from center. After stopping for 250 ms the floor guard requires each axis within 0.19, feet within 0.01 of level and grounded. A nearby sample at 334.4 s put x at 3.73, 0.23 off center. The sample cannot identify the precise failed predicate at decision time. The positive test starts centered. A follow-up should test the transition from real movement to a settled stance and record offsets and ground state before considering any change. Keep the safety margin. The Y32 south branch yielded (9,32,8) and (9,32,9), identical to control. Two raw reached the surface at 669.2 s. At 12:04:13 a checked smelt consumed two raw and one coal and gained two ingots. Fourteen branch records. Active in extract with no cargo, zero no-progress runs, zero interruptions and two displacements.
- **Dev-03** spent 610 s on iron versus 619 s retained. Same four ordinary Y37 blocks above the west branch at Y36. Three raw surfaced at 519.5 s and one at 621.7 s. Checked smelts at 12:17:09 and 12:18:32 consumed three and one raw respectively with matching ingot gains and one coal each. Sixteen branch records. Active in extract with no cargo, three no-progress runs, one interruption and one displacement.
- **Dev-02** spent 635 s on iron versus 592 s retained. Fourteen full branches at Y48 through 24, foot at 20. No sampled visible iron, ore cut, pickup or smelt. The checkpoint failed after six runs without progress, zero interruptions and zero displacements. The judge failed pickup and loaded return.

All six runs had minimum sampled health 20, zero deaths, zero standing pillars and zero gate blocks. Each candidate had one surface-block and one torch-spacing flag. Retained dev-02 had the same pair. Retained dev-01 also had a pillar attempt and repeated timeouts. Retained dev-03 had surface blocks and cannot-harvest. The lower flag weights cannot be attributed to floor recovery. Native timing and preparation varied, and no floor action passed its prerequisites.

### Evidence and reproduction

Use ~/.mc-player-offline/runs/<run-id>/ and ~/.mc-player-offline/baselines/3e07ee4b1-*.json. Union bot/brain/state/autopilot-state.json ironViews[].ores by xyz, classifying one below each recorded foot as floor. Inspect floor events for decisions. This covers returned tunnel calls only, including visible vein scans and the candidate's pre-entry check. Interrupted branches and other observations may be missing. The 24-record cap did not bind. Match positions against bot-shared/ledger/*/OzoOffline.jsonl dig rows, then compare samples.jsonl raw inventory changes and surface loads, checked journal smelt outcomes and autopilot-missions.json delivery. Result and gate-log files give flags, judge and violations. The ordinary digs account for all observed pickups. No floor credit is inferred from the judge.

Each manifest matched its pair except code and run key. Dev-01 flat 1082 condition 4a639f1ea4907015, dev-03 hills 1522 condition 61a3b3ea10a9b4ba, dev-02 meadow 1355 condition 5101dbf06a18f564. Bed e3c6f82de4, Ozo b7b67a868b2a, Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7, Mineflayer 4.39.0. Fresh serial localhost runs from 11:52:32 through 12:38:14 UTC. Standard lock, closed-client and resource guards. Sampled durations 903, 901 and 903 seconds at unchanged 900 s limits. No skips, cache hits, guard aborts, fixture or infrastructure errors. No remaining lock or matching child found. No paid calls, held-out worlds, other scenarios, live play or deployment. One run per development world cannot estimate reliability.

107 focused tests passed with zero skips before freezing. The candidate uses the existing mission opt-in. Disabling missions removes this path. To reproduce in a checkout at the frozen candidate, set the dependency paths to the existing main checkout and run the following with the game closed.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
node --test test/floor-iron.test.js test/autopilot.mission.picker.test.js test/autopilot.mission.test.js test/autopilot.retry.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/fix-step-iron.test.js
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$sha = '3e07ee4b1e806877fff86e8d3c5cc9706512acb1'
foreach ($world in 'dev-01','dev-03','dev-02') {
  node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world $world --repeat 1 --fresh --keep --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
  if ($LASTEXITCODE -ne 0) { break }
}
~~~
