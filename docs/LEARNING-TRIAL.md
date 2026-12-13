# Does Ozo learn over 100 Minecraft days? (#470)

**Preregistration and executable protocol, no field results.** Zero Minecraft days, zero observed pairs, no engineering repeat and no effect estimate. The synthetic tests exercise the recorder and failure paths. They say nothing about player performance. This is a development experiment under #439. It does not close #470 or establish that #453 or #465 passed.

## Protocol version

`settled-base-learning-v2` changes probe eligibility and retires ambitions as a score after [audit findings F1, F4 and F5](AUDIT-SETTLEMENT-LEARNING.md). Start a separate study for v2. Keep v1 ledgers, checkpoints, reports and their original frozen checkout together. Use that checkout to inspect v1. The policy check rejects v1 ledgers under v2, including for report and resume. Do not relabel, rewrite or pool them. Likewise keep earlier v2 results with their original frozen checkout and summary rules. Gametime alone cannot reconstruct the missing daylight observations.

## Field card (PowerShell, from a clean committed checkout)

These first two commands are offline and need no bed.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/learning.js design
node --test --test-concurrency=1 test/offline.learning.test.js test/offline.experience-route.test.js
node --test --test-concurrency=1 --test-name-pattern='(CONTROL|REGRESSION) L' test/offline.audit-cooperation-learning.test.js
```

Only after the bed is released, review the fixture, code and permissions. Use an already provisioned default offline bed, Java 21, 1.21.6 jar and trusted local dependencies. Close Minecraft and live play. Reserve up to 30 GiB plus 6,000 MiB free. No scheduler, live world, held-out set, account token, model key or services are needed. Do not use an external driver, give advice or inject commands. The solo sandbox authorizes ordinary autonomous survival and home work in the work zone. Keep the bot's own choices, free time, safety checks, property and permission limits. No agreement with another player is a treatment variable.

```powershell
$trial = node tools/offline/learning.js init | ConvertFrom-Json
$trial.id
$trial.plan | ConvertTo-Json -Depth 12
node tools/offline/learning.js step $trial.id --play-one
node tools/offline/learning.js report $trial.id
```

Save the returned ID and plan outside the checkout. The first step stages a common origin. Inspect it before any gameplay. For each subsequent session run the same single step command once, review the next job and inspect any concerns before continuing. No automatic chaining. From a new shell set NODE_PATH again and assign the printed ID to $trial.id or substitute the literal ID. Report requires a clean checkout at the exact plan.head commit and verifies checkpoint bytes without starting Java or taking the bed lock. Export the final report outside the checkout and retain the local evidence. Redact paths and logs before sharing. Never publish server.properties, which contains a disposable RCON password.

```powershell
# From another shell with the same ID, or use Ctrl+C in the running shell
node tools/offline/learning.js stop $trial.id
node tools/offline/learning.js report $trial.id
# Only after examining the failed attempt and resolving the cause
node tools/offline/learning.js resume $trial.id --play-one
```

A stop file persists until explicit resume. During play it is checked at RCON boundaries and on the guard timer. Allow startup, a pending RCON call or synchronous filesystem work to return. A stop discards the current attempt. A death is terminal. Stop the study on a rule breach, unauthorized intervention, state leak, unexplained corruption, code drift or exhausted budget. Do not reroll disappointing outcomes. Perform a manual rules review of the logs and samples before treating results as usable. The runner cannot independently detect every breach. A guard refusal before work begins leaves the job pending. On suspension report the missing jobs even if recovery is impossible.

## Treatment and design

* The plan fixes the exact clean HEAD, commit archive, SHA-256 build, Ozo profile and seed tree, baseline state, flags, Java and Node versions, jar hash and declared/resolved package versions. The harness checks them across steps and checks installed code before and after play. Borrowed modules are version checked, not byte pinned. Use an unchanged trusted installation. Changes to the harness require a new study.
* One flat development history, world seed 453001. Normal survival, no natural mob spawning, daylight on, clear weather, border 160, work radius 46. The bed's settled-base home, four oaks, seeded ores, start (0.5,64,0.5), bed, chest, table, furnace and settled-base kit are staged once with an inert offline client. Both first sessions copy the same stopped save, including OzoOffline's playerdata. No replenishing, teleporting or rebuilding on resume. Copies share a logical world ID so memory resolves, never writable state. A single direct join.js child uses the offline preload, autonomous planner-off profile and settlement flags plus routes and skill learning. No Smeo, board or bakery intervention.
* Each arm gets twenty five-day blocks. One day means 24,000 active gametime ticks, measured between unfreeze and freeze. Clock drift during server startup and skips from sleeping do not earn credit. Small sampling overshoots reduce the next target. The final tolerance is 0 to 100 ticks beyond 2,400,000. Campaign random seeds are 470000 plus ending day. Retained goes first in odd blocks, reset first in even blocks. Timing and world updates remain nondeterministic.
* After each block both clients exit. Both keep their own whole world including inventory, equipment, position, stats, terrain, containers and builds. Retained restores every byte of brain/state including world observations, routes, costs, episodes, goals, mission state, interests, campaign-shared files and logs. Reset replaces the whole folder with first-life profile.json, zone.json, goals.json and strategy.md **before every block**, including probes. Both receive the same empty shared directory if absent. No other runtime files carry over. Thus this is five-day forgetting of all private state, including operational context. A specific memory module cannot take sole credit. Both can relearn within blocks and infer history from physical evidence.
* After days 25, 50, 75 and 100 replay **two disposable copies of that retained checkpoint** for 6,000 ticks each, seed 471000 plus day, alternating first arm by probe index. Only private state differs. Neither probe feeds either campaign. This conditions on retained terrain, which may favor familiarity. World and state hashes are checked on installation, the map must match the world and player, and RCON must verify the bag, position, survival mode and continuing clock. A live start discrepancy between probe arms or absent memory contrast disqualifies the pair. Same save bytes do not ensure identical random updates or startup delay. Keep clock records with the result.

### Probe clocks

While frozen before play, record gametime (`zero`), day number and daytime separately. Each arm must start 0–600 ticks after the same saved gametime. The starts must be on the same day, at most **20 ticks apart**, with the same signed difference in daytime as in gametime. Missing or invalid clock readings disqualify the pair.

Both starts must fall in the same phase. Apply the same test at the projected 6,000-tick endpoints, including day rollover. Phase starts in ticks are 0, 1800, 2000, 9001, 11500, 12000, 12542, 12700, 13000, 22000, 23000, 23301 and 23460. These cover dawn, leisure, work, dusk, sleep and night safety windows. This screen cannot equalize every action deadline, random update or sampling overshoot. Project without sleep so an arm's subsequent choice to sleep cannot decide eligibility. Keep both arm observations for a disqualified pair, mark it confounded and leave all probe deltas null. Do not rerun to improve coverage.

## Limits and interruption

49 scheduled sessions including origin and probes, maximum 54 attempts, 120 reserved server hours including failed attempts. Active limits are 7,500 seconds per block and 480 per probe. The session deadline adds 240 seconds for setup and shutdown, with 180 + 240 seconds for origin. The deadline initiates cleanup, which can take longer. One server at a time with 1 GiB Java heap and two active processors, one bot, zero paid calls. The default bed lock, registry, resource/port checks, localhost binding and 30-second live guard apply. Disk checks sample usage and cannot guarantee a hard quota. Budget, guard, lost observations, unclean server stop or invalid save prevent advancement.

The workspace is under ~/.mc-player-offline/learning-XXXXXX. An atomic checksummed ledger charges an attempt before execution. Each try-N gets a new scratch directory, Ozo log and server log. Only a clean, verified exit can commit world, state and trace.json hashes with the row. Incomplete directories are never searched for newer saves. A process crash leaves a running entry. Before resuming check for surviving children and locks. Forced parent death cannot guarantee cleanup. Never kill processes by name or remove a lock to force a run. Resume rechecks the frozen plan, first-life folder and required parent, marks the old attempt interrupted and repeats that job from its committed input. Damaged inputs are refused without silent fallback. Checksums protect against accidental corruption, not a malicious writer. Rollback means stop and leave the private workspace archived. No live settings change.

## Prespecified analysis

Report every five-day point and every probe, including attempts, skips, ticks, costs, start checks, checkpoint hashes and denominators. Curves contain retained, reset and retained minus reset. Zero records a raw tie. Null means missing evidence or no opportunity. A missing arm leaves the pair missing. Main trajectories are confounded by environmental progress. Report coverage out of four using the rule below. Inspect retries separately. These are repeated measures on one history. No independent-history confidence interval, significance test, composite win or automatic promotion. Include negative differences and failed starts. Do not pool with #453's directed route task.

Keep natural time. Each probe's opportunity record gives each arm's start daytime and projected daylightTicks in [1800, 11500) over exactly 6,000 ticks, wrapping at 24,000. This projection ignores overshoot and possible sleep. Trips, crafted item increments and injuries describe the observed window. Missing arms or unavailable counts stay null. Daylight is context, never a matching override or proof of activity.

For matched probes, idle means both arms recorded zero trips, zero crafts and zero injuries, even in daylight. Any positive count establishes activity. Otherwise an incomplete record leaves activity unknown. Per metric, separate zero deltas into idleTies, unknownActivityTies and measured ties (activity observed). A tie without opportunity is not evidence of no effect. Only measured ties and all finite nonzero matched differences enter observed and meanDelta. Keep the raw deltas for inspection. This activity screen depends on outcomes and the mean is descriptive only.

Preregister recovery as expected null because injuries should be rare with mob spawning off. Navigation is also expected null in windows with zero projected daylight work. These expectations concern missing denominators. Keep actual observations whenever both arms supply the required opportunities.

| Curve | Measurement within each block or probe | Limitation |
| --- | --- | --- |
| Efficiency | Increment in server crafted item counts per active day | Volume can reward waste. Missing stats or counter rollback gives null. |
| Independence | Fraction of unassisted samples with health at least 16 and food at least 14 | Measures self-maintenance. Idleness can score well. |
| Navigation | Returns within five blocks of home (3,64,3) per observed excursion reaching 16 blocks | Three-dimensional sampled distance, no route optimality or intent claim. |
| Recovery | Episodes at or below 10 health followed by at least 18, divided by episodes | Unresolved episodes count against recovery. Death ends play. |
| Ambitions (retired) | Both arm scores and all deltas are null in every window. The summary retains four planned windows, zero observations, zero ties and a null mean. | A first-life probe cannot ripen a revisit in 6,000 ticks. In longer blocks, forgetting lets the same work appear new again. |

Keep `counts.ideas` as raw evidence only. It counts done IDs in the final interests record absent from that arm's starting done IDs. First life starts empty. A missing or unreadable final record or unknown retained baseline gives null. Zero means a measured absence of new IDs. Reset can show one and retained zero for the same repeated visit. The bounded interests queue can also evict IDs. These counts cannot establish world-wide novelty, physical completion or learning.

Samples are roughly three seconds apart, faster near the boundary. Short events may be missed. Excursions and injuries start afresh in each window. Inspect raw traces, saved stats, interest records and logs alongside curves.

## Separate engineering repeat

After the frozen study, keep the original clean harness checkout. Review a trusted local candidate with the same profile, seeds and dependencies. Use its full 40-character commit ID in place of SHA below.

```powershell
$engineering = node tools/offline/learning.js init SHA | ConvertFrom-Json
node tools/offline/learning.js step $engineering.id --play-one
node tools/offline/learning.js report $engineering.id
```

Use the same review and stop procedure for the new ID. Both arms switch once **after** the day-50 probes. No edits during play. Contrast changes from day 50 to 75 and 100 with those of the original study, by arm. This is a separately generated same-seed world and an engineering intervention with history and timing confounds. Never label its gains frozen-code learning.
