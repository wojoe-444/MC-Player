# What the two high warnings captured on dev-01

On 2026-12-12 UTC, [170017](OFFLINE-IRON-6C41EB6-HOUR.md) scored 15 versus 8 in [142840](OFFLINE-IRON-1AA6092-HOUR.md). Two new highs account for six points and one extra medium torch alert for one. Keep both scores as recorded.

* **Pillar** is very likely a false attribution of a successful ladder round trip. The search may have changed its timing and depth. There is no evidence here of an attempt to build a tower.
* **Timeout** is credible evidence of wasted navigation. The strongest leads are pickup walks to another elevation and separate zero-yield wood retries. The high spans multiple steps after mission failure. Direct causation by adaptive branch length is unlikely for either warning. Indirect effects through terrain, supplies and scheduling remain possible. Two stochastic hours cannot estimate rates or isolate effects.

## A 20-second window straddled three steps

The 17:07:00.241 flag starts at 17:06:40.241. Its rounded excerpt stays within 1.3 horizontal blocks, rises from Y44 to 65.1 and ends at 44.7. Server samples at play seconds 377.6, 383.6, 386.6, 389.6, 392.6 and 395.7 give Y48.89, 63, 64, 60.16, 51.31 and 44. The two placements match the entire ledger window.

| UTC | Evidence |
| --- | --- |
| 17:06:40.670 | Last ladder at (10,44,3). Iron ends OK at .843 after extending from 48. |
| 17:06:40.997–50.627 | Tool-kit starts holding a ladder. The idle log confirms ascent via ladder. |
| 17:06:51.577–52.843 | Table placed and removed at (10,64,3). Checked craft c-mxko372m-13 gains a stone pickaxe. Excerpt shows the axe digging the table. |
| 17:06:53.060 | Iron resumes with axe at (11,64,3). |
| 17:07:00.255–00.336 | High snapshot airborne at (10.3,44.264,3.5). Idle log confirms arrival at Y44 and transition to extraction 95 ms after flag. |

In 142840, tool-kit also went up from Y40 at 14:39:06, placed and removed a table at the same surface cell at 14:39:17.368 and 18.625, then iron reached Y40 at 14:39:27.553. Server samples at 617.7–638.8 s show Y41.83 → 64 → 40. No pillar alert. That cycle took over 20 seconds. Neither its exact jump count nor the effect of analysis phase can be recovered. Both runs ended with zero new standing pillars.

In brain/telemetry/index.js a jump is a ground-to-air transition with upward velocity above 0.1. In brain/telemetry/detectors.js pillarFlag, **any placement** bypasses the pitch requirement. Three jumps plus a non-block in the **last sample** suffice inside the horizontal limit, regardless of peak range or net gain. Thus “looking down” and “with stone_axe” need not describe any jump. The clipped net gain hides 21.1 blocks of range. The raw window has expired. The diagnostic reproduces the data with neutral pitch and invented jump times, then changes only the final held item and loses the flag. This tests sufficiency, not the original jump sequence.

## What ten timeouts mean

Telemetry listens for path_update status timeout. failFlags groups solely by failure type over 300 seconds, medium at five, high at ten. Only the last note appears. Analysis runs every 15 seconds and suppresses continued flags of equal or lower severity, refreshing the suppression timestamp. Counts can overlap and cannot be summed. A path update, a checked goto and a whole step have different boundaries.

The medium at 17:34:16.532 ended on iron. The high at 17:36:31.598 covers 17:31:31.598 onward, overlapping that medium by 164.934 seconds. The mission had closed at 17:31:01.005. The high snapshot shows wood-stock at (-9.5,64,-4.5) with 16 logs. Raw events for both windows have rotated out. The journal preserves six checked failed goto calls inside the high. All request 6000 ms with digging disabled. As brain/skillcontract/run.js traces notable gotos after execution, the start below is outcome time minus duration. These are candidates, **no one-to-one match to the ten is available**.

| Approximate start to recorded end UTC | Observed cell → target | Inventory change |
| --- | --- | --- |
| 17:33:33.255–37.263 | (10,14,0) → (10,12,-1) | none |
| 17:33:53.512–59.591 | (10,14,-6) → (10,12,-5) | none |
| 17:34:03.054–07.093 | (10,14,-7) → (10,12,-8) | none |
| 17:35:19.587–24.045 | (4,64,11) → (4,66,11) | +2 logs |
| 17:35:41.719–46.197 | (-9,64,3) → (-11,66,4) | +2 logs |
| 17:36:26.892–31.408 | (-10,64,-6) → (-10,68,-5) | +1 log, −1 sapling |

The three underground calls cost 14.126 s. The earlier north branch had dug the Y13 cells above all three targets. The later tunnel laid cobblestone there at 17:33:32.777, 47.889 and 17:34:02.573. Samples show Y14 throughout, including three consecutive samples at Z−0.42 and a reversal from −5.57 to −4.5. The bot was seeking positions below its new floor. It finished 20 blocks at 17:34:23 and extended to Y4 at 17:34:45. The earlier Y12 north cut was only 12 blocks, within the old limit.

The surface calls cost 13.452 s. The first two followed log digs one block above target by about 3 and 2 ms respectively. The last followed the Y68 dig and replant. The ledger shows 16 then five log digs in the two wood runs, both OK, separated by stash, tool-kit and storage. Inventory gains during failed walks do not establish which entity was collected. The cost is elapsed call time, not proven recoverable time.

The common candidate is S.pickup in brain/autopilot/skills.js. It chooses a nearby item and walks to a fixed GoalNear of radius 0.6 for up to six seconds without digging. A falling or already collected drop can leave a stale goal. The outer budget is checked before a walk. Mining calls pickup every third iteration (brain/autopilot/mining.js), and chopTree calls mine with pickup. The tunnel forward fallback instead requests ten seconds. No retained entity IDs tie the goals to particular drops. In brain/autopilot/plan.js adaptive requires trip and shaft history. The post-failure 20-block walk alone cannot establish adaptive execution.

## Cross-checks and a separate failure worth fixing

| Flag UTC | Evidence within or around the window |
| --- | --- |
| 14:37:39.383 and 17:10:00.719 | Both first wood runs had a roughly 12 s failed goto to (9,68,2), then failures near (11,68,-6). Both ended OK with +17 logs reported. Raw splits unavailable. |
| 15:09:25.313 | Three failed high log-area walks at 15:09:01–18 gained logs. Wood ended OK with +16 reported. Raw split unavailable. |
| 15:25:55.872 | Complete replay gives three pursue timeouts at Y6 and two wood-stock at Y64. The pursuit targets were Y4. Two failures and a partial result illustrate why counting failed calls misses events. |
| 17:49:02.212 | Complete replay gives three wood-stock timeouts at 17:46:35–49 and two at 17:48:47–53. Another at 17:49:04 falls outside. Both steps ended OK, reporting +4 and +6. |

At 17:52:19.882–32.001 and 17:56:09.529–21.675, **four wood-stock timeouts per burst** occur about four seconds apart. The last sample before each is (9.5,64,3.61). Both journal results report one tree reached out of one tried, six candidates, zero logs cut, and about 19 seconds charged each. No ledger digs in either burst. The idle log records refusals on established oak at (9,64–66,2) and leaves at (9,67,3) nearby. A repeated unproductive approach is credible. Exact path goals are absent. The prior hour also has zero-cut results at 15:18:22 and 15:21:29, but much shorter. The earlier regression in test/fix-flag-repeated-failure-wood-stock.test.js concerns noPath after failing to reach home. These walks reached home. Preserve protection of established blocks.

Prioritize testing pickup against a disappearing or falling item and a drop below a sealed floor. Separately test repeated approaches near protected logs with no change in position or yield. Capture path status with goal, step, call ID and item lifetime before assigning the ten to callers. For pillar review, distinguish ladder travel from stationary jump attempts using vertical range and placement context, retaining a genuine failed-jump control.

## Offline reproduction

On 15268a0 with Node 22, run `node tools/offline/diagnose-iron-hour-flags.js` from the repo. It reads only the two retained directories under `~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-{142840,170017}`. No server or fixture required. It merges overlapping 150-second telemetry windows once, checks coverage before replaying the real detector, prints raw timeout positions and joins journal calls by cid with ledger cells. Exactly one timeout flag per hour has complete coverage. Missing coverage is unknown.

Sources in each directory are flags.jsonl, samples.jsonl, bot/idle.log, bot-shared/ledger/a7a4/OzoOffline.jsonl and bot/brain/state/ (journal/2026-12-12.jsonl, snapshots and telemetry/windows). Compare UTC fields and ledger epoch milliseconds. Server sample t is elapsed play time. Excerpt seconds are rounded relative to the detector window and include a five-second lead-in. The analysis changes no scoring or behavior.
