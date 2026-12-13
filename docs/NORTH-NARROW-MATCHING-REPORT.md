# North-narrow offline stop matching

**Proximity retained 1 of 8 same-cell repeats (12.5%), below the
preregistered half threshold.** Neither qualified training anchor reached
half. The one cross-cell merge is a separate observation. These are
counterfactual lookups on one development course, with no estimate of
arrival benefit or evidence that a split or merge was correct.

## Evidence and eligibility

The protocol was committed at 992881c before opening stop records.
The inventory covers seed 453011 in the December 12 detour series
(3d63783 and 50f7554) and proximity attempts (9d3137a and 723e360).
The eb67a60 precheck supplied no field encounter. Session eligibility
follows each original report's gate. An interrupted series does not erase
a completed pilot or qualified training session.

| IDs | Plain encounters | Disposition |
| --- | --- | --- |
| E1, E2 | First series pilots | E1 qualified. E2 failed clean shutdown and lacks a final result |
| P1, P2 | Second series pilots | Both qualified |
| D | Second series training | Qualified anchor |
| R, Z | Second series retained and reset | Both audited, shared checkpoint |
| F | First proximity training | Invalid timing, no checkpoint |
| B | Buffered training | Qualified anchor |
| O | Buffered off | Invalid coverage, shared B checkpoint |

Ten separate dispatches yielded ten distinct rounded starts. Seven sessions
qualified and three had recoverable geometry only. No selected decision
lacked start or goal provenance. Unstarted arms supply no stops. E1, P1
and D had sampling gaps over three seconds allowed by their original gates.
Their decision records support geometry only. They would fail a uniform
three-second coverage requirement.

Use one trace per session, taking the failed plain dispatch's decision.from
and original waypoint before any guided or memory action. Embedded result
copies, repeated obstacle snapshots, fork baselines and later route vertices
add no observations. The ten decision timestamps were distinct. Each
training first hit matched its persisted obstacle. All starts were at Y 64
and aimed east toward the same XYZ goal (28, 64, 0). Production obstaclePair
uses raw 12-block cells and persisted rounded geometry, checking goal,
height, four-block horizontal radius and bearing cosine of at least 0.95
for nonzero displacement. No parameters changed.

## Paired results

Each row uses a fresh single-anchor history. A split means only cell had
a prior hit, a merge means only proximity did. Retention is both divided
by both plus splits. Self comparisons were excluded before counting.
No other start was identical to an anchor.

| Qualified anchor | Split | Merge | Both | Neither | Retention |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 3 | 1 | 1 | 1 | 1/4 |
| B | 4 | 0 | 0 | 2 | 0/4 |
| Pooled | 7 | 1 | 1 | 3 | 1/8 |

D retained P2 and merged R. E1 missed both anchors under both rules.
B also missed R under both rules. All other primary comparisons split.
The 12 directed comparisons reuse seven encounters. Five stops are tested
twice, D and B are compared in both directions, and R and Z share a save.
These are dependent observations. Excluding training stops as queries
leaves 5 splits, 1 merge, 1 both and 3 neither (1/6 retained). This is
a supplementary check.

### Invalid-session geometry only

| Anchor | Queries | Split | Merge | Both | Neither |
| --- | --- | ---: | ---: | ---: | ---: |
| D | E2, F, O | 1 | 0 | 1 | 1 |
| B | E2, F, O | 2 | 0 | 0 | 1 |
| F | All nine other stops | 3 | 0 | 3 | 3 |

F is a reconstructed first hit from invalid training. B against O
reproduces the recorded cell-only split. None of these rows enters the
threshold test or earns a probe score.

## Follow-up on the seven splits

All seven same-cell splits exceeded the four-block radius at stored
precision. Horizontal separations ranged from 4.24 to 7.07 blocks,
height differences were zero and all bearing cosines exceeded 0.99.
The radius alone excluded these matches. This descriptive check was
added after seeing the primary results. It does not justify picking a
larger radius from this course. That would also need controls for
different obstacles near one another.

## Buffered off timing

On 2026-12-13 UTC, samples 259 and 260 span 04:51:10.760 to
04:51:14.363 (3,603 ms by wall stamps, 3,602.712 ms elapsed).
The sole walker stall was logged at 04:51:14.572, **209 ms after**
sample 260. Its timer was 7,676 ms late on a 250 ms cadence, implying
a check interval from about 04:51:06.646 to 04:51:14.572. The entire
sample gap falls inside even the lateness window starting at 04:51:06.896.
The runner recorded 3,149.099 ms after the response. The two processes'
timings overlap but cannot identify a cause or prove continuous suspension.

## Reproduction

From the repository root with Node 22 and dependencies on NODE_PATH,
run the following serially. The analysis reads a fixed private inventory
under the local offline directory and prints sanitized classifications.
The synthetic tests require no evidence.

~~~sh
node --test --test-concurrency=1 test/offline.north-narrow-matching.test.js
node tools/offline/north-narrow-matching.js
~~~
