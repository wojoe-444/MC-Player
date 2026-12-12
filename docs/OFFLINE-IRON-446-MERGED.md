# Floor iron after merge, two dev-01 field trials

2026-12-12 UTC · #536 / #446 · frozen main 7f0157c90953e76d8ace22745738f35674a3bd26

**Both trials cut the floor, verified the immediate return and delivered the ingot. Only 131651 demonstrated centering and subsequent branch selection.** It reached three delivered while still active at cutoff. In 133205 the expedition failed on shaft access after one delivery. Both passed the scenario judge, which checks descent, raw iron, surface return, pillars and deaths. Neither completed the 16-ingot mission.

## From stance to delivery

Both started with a 12-cell south tunnel from (10,48,3), then went west seven cells to (3,48,3). The only iron dig before each first receipt was (2,47,3). Both floor events recorded cut true, raw +1, back true and recovered. Signed offsets below are blocks from the original stance center. All snapshots were grounded, with absolute z offsets below 1e-12. Arrival, before-dig and return had zero horizontal velocity.

| Run | Arrival x | Centering and before-dig x | Step (x,y) | Jump (x,y) | Returned (x,y) | First raw / loaded at surface, s |
| --- | ---: | --- | --- | --- | --- | --- |
| 131651 | -0.200000 | Offset rejected, 2 ticks to -0.075343 | (-1.20,-1) | (-0.80,-1) | (-0.164505,0) | 436.6 / 445.6 at Y64.15 |
| 133205 | +0.012678 | Ready, unchanged | (-1.20,-1) | (-0.80,-1) | (+0.050727,0) | 279.5 / 288.5 at Y64 |

The local event establishes the landing before travel. By the first raw sample the bots had already moved to x=9.75 and 3.88 respectively. Only the first arrival exceeded the 0.19 axis limit. This supplies one gameplay example of correction beyond the [earlier trials](OFFLINE-IRON-446-CENTERING.md).

Each row is one checked journal smelt, consuming one coal and as many raw as ingots gained. Read-only observations of the mission file every two seconds (at most 470 polls per run, ending at result) captured these saved checkpoints. Times are UTC, with cargo and delivered shown after each smelt.

| Run and mission | Source | Checked time and receipt | Gain | Checkpoint time, stage | Cargo / delivered |
| --- | --- | --- | ---: | --- | --- |
| 131651 iron-expedition-mxkg1eqn | Floor | 13:24:38.306 c-mxkg57me-1o | 1 | 13:24:38.491 prepare | 0 / 1 |
| 131651 same mission | Ordinary (9,32,8) and (9,32,9) | 13:30:43.355 c-mxkgctjr-2c | 2 | 13:30:43.645 descend | 0 / 3 |
| 133205 iron-expedition-mxkgiqka | Floor | 13:37:15.408 c-mxkglfhx-w | 1 | 13:37:15.409 prepare | 0 / 1 |

The second load in 131651 appeared at 767.8 s, reached two raw at 771.5 s and Y63.8 at 798.5 s. The same mission had cargo 2, delivered 1 at 13:30:22.738. Both bots spent their first ingot on a checked shield craft. Ending bags held two and zero ingots respectively. No other ledger iron digs or later unrelated checked smelts occurred. The failed mission's history value of zero in 133205 would lose its earlier delivery if read alone.

## Branches and failures

- **131651** initially failed iron at 13:21:59 with 48 of 50 ladders. After the floor delivery the Y48 history continued north 12 then south 12, reusing the completed south corridor and avoiding west. At Y40 it chose west then north, at Y36 south then west, and at Y32 north, south (stop at five with two ores), west then south. All unspecified lengths were 12. No floor discontinuity in 12 branch records. West remained available on deeper levels. The last ladder placement and mission resume were at Y28, with sampled minimum Y29. Final checkpoint active, extract, 11 runs, one total failure, one interruption, two displacements, zero consecutive no-progress runs.
- **133205** ended with just the first two branch records. Zero discontinuities here give no evidence of the next heading. Iron failed at 13:37:19, 13:39:21 and 13:41:42 with “no path to registered shaft bottom”. The mission failed at 13:41:42.273 after three consecutive failures in six runs, one interruption, four displacements and two holds. Between failures one and two, ladder placements extended down through Y41. The second iron action began at (10,40,3) and the following tool-kit began at (11,64,3). Sampled minimum Y40. Pursue reported still above Y22 after the shaft ride both before and after mission failure. Later ordinary iron activity ended the sample at (10.50,41,-11.34) without another pickup. The observations do not isolate why the foot check failed.

The earlier seven repeated stops at the cut did not recur. Only one run exercised the follow-up choice, on one development seed. No reliability, causal timing, live-world or acceptance claim follows.

## Other symptoms and guard outcomes

Both had minimum sampled health 20, zero deaths, zero new standing pillars, zero gate blocks and a shelter flag for 32 surface filler blocks. Log-only torch spacing violations numbered five and six respectively. Run 131651 had weight 3 including a torch spacing flag and five timeouts in five minutes ending at wood-stock. Run 133205 had weight 1 for shelter alone.

Journal non-success counts below include nested actions and shadow retry records. They are not independent mission failures. Both logged one seeds and one restock failure.

| Outcome | 131651 | 133205 |
| --- | ---: | ---: |
| Gather no-target | 13 | 5 |
| Partial craft / missing ingredient craft | 8 / 0 | 6 / 16 |
| Goto forbidden / other failure / partial | 3 / 2 / 1 | 4 / 2 / 0 |
| Iron failure / shadow retry no-target | 1 / 0 | 3 / 3 |
| Storage-room failure / pursue failure / pursue retry missing ingredient | 0 / 0 / 0 | 1 / 2 / 1 |
| Mission failure / superseded home / superseded iron | 0 / 0 / 0 | 1 / 1 / 1 |

## Reproduction

Two separate fresh, kept baselines, serial from 13:16:51 to 13:32:02 and 13:32:05 to 13:47:16. Last samples 900.3 and 900.9 s. Normal lock, closed-client preflight, resource checks and 30-second guard enabled. Both exited 0 with no cache hits, contention, skips, aborts, fixture or infrastructure errors. No bed lock or matching run child remained at inspection. No overrides, tuning, live data, paid calls, held-out worlds or deployment.

Flat dev-01 seed 1082, 900 s, condition 4a639f1ea4907015, run key e05af6a758fd0cbb shared by both, bed e3c6f82de4, Ozo b7b67a868b2a, Minecraft 1.21.6, Mineflayer 4.39.0, Node 22.23.5, OpenJDK 21.0.7. Run once per trial from the frozen checkout.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
node tools/offline/bed.js baseline --commit 7f0157c90953e76d8ace22745738f35674a3bd26 --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
~~~

Local evidence under ~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-<suffix>/ and baselines under ~/.mc-player-offline/baselines/7f0157c90-iron-shaft-round-trip-20261212-<suffix>.json. Compare manifest.json, result.json, flags.jsonl, samples.jsonl and steps.jsonl with bot-shared/ledger/*/OzoOffline.jsonl. Under bot/brain/state inspect autopilot-state.json ironViews, autopilot-missions.json, gate-log.json and journal/*.jsonl by receipt ID. Intermediate checkpoint values above were transcribed from the bounded observer's output.
