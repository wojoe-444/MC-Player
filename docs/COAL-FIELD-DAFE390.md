# Offline coal survey at dafe390

All four development arms passed the unchanged [field judge](COAL-FIELD.md).
The changed arm recorded one verified replacement between publication and
first sight. Neither player sent an observed survey interaction in any arm.

## Procedure and results

I used clean main at `dafe390a7fe3594d991e88a82d7354b2f6d2fd45` for
all four runs, applying the [diagnostic protocol](COAL-FIELD-DIAGNOSTIC-PROTOCOL.md)
to this pin. The dry run and saved runs agreed on fixture
`f746331bb4133283fa99b9cc60791ca59027a120`. All 47 serial tests passed
across offline.coal-field, offline.coal-field-audit, board.module,
board.teaching and coal-field-click-origin, including two-process board
visibility. I inspected each result and cleanup before proceeding. Each
row used a fresh dev-01 campaign with a three-minute play window, once,
in order. Replaying the saved judge inputs reproduced each verdict.

| Arm | UTC run suffix | Seconds | Verdict (exit) | Samples per player / last second |
| --- | --- | ---: | --- | --- |
| Enabled | 20261213-042623 | 181 | Pass (0), confirmed | 52 / 181.2 |
| Disabled | 20261213-043023 | 183 | Pass (0), both fallbacks with teaching off | 56 / 182.5 |
| Decline | 20261213-043427 | 180 | Pass (0), lead available at declined fallback | 56 / 180.4 |
| Changed | 20261213-043804 | 181 | Pass (0), corrected | 38 / 181.5 |

## Submit timing

Times below are monotonic microseconds. Field start is the runner's
`since`. The observer records the scheduler start of board.teaching as
`dispatch`. Each submit was the player's first and only one in that arm.

| Arm | Player | Submit minus field start | Submit minus dispatch | Published minus field start |
| --- | --- | ---: | ---: | ---: |
| Enabled | Ozo | 14,291,418 | 2,285 | 14,296,314 |
| Enabled | Smeo | 24,691,662 | 5,281,209 | 24,695,536 |
| Decline | Ozo | 13,400,366 | 2,973 | 13,418,806 |
| Changed | Ozo | 31,003,629 | 5,645 | 31,013,229 |
| Changed | Smeo | 35,475,564 | 3,324,653 | 35,621,375 |

Disabled had no submits. In each sharing arm, Ozo observed coal during
ordinary play, checked it again during teaching and submitted at board
sequence 2. The lead appeared at 3. Smeo read 3 at the relevant fallback,
with health and food both 20, a pick, no fuel and no known coal site.
The two replies advanced the respective journals to 4.

## Opportunities and verification

- **Enabled.** Relative to Ozo's published marker, Smeo began walking
  at +5.115677 s, first saw coal at +10.296805 s, arrived at +10.391316 s
  and checked coal again at +10.392508 s before reporting confirmed.
- **Disabled.** From field start, Ozo saw coal at 22.332610 s and reached
  a fallback carrying 12 fuel at 27.196067 s. Smeo reached a matching
  fallback at 29.222716 s with health and food both 20, a pick, no fuel
  and no known coal. Both hooks were absent. Only greetings were written.
- **Decline.** Smeo's policy was decline. The eligible fallback occurred
  4.370763 s after publication. In both controls Smeo had no survey
  dispatch, goal, target sight, saved target cell, reply or receipt.
  The final block remained coal.
- **Changed.** Smeo began walking 1.139841 s after Ozo's published
  marker. The runner verified one coal-to-copper change for sequence 3.
  `change.before - published.us` was **+2,054,339 µs**. The change and
  verification took 1,474 µs. `firstSight.us - change.after` was
  **+2,367,476 µs**. Smeo first saw copper at +4.423289 s, arrived at
  +4.454071 s, checked copper again at +4.455389 s and reported corrected.

Both trips had recorded movement. Smeo's isolated sight memory matched
the final terrain in each. Each checkpoint receipt matched the world,
learner, target, lead tick and public answer. Ozo had no survey goal.
All 175 recorded permission readings were false. No trace reported an
error or overflow. Each result carried one idle flag.

## Clicks, continuity and cleanup

There were zero in-window clicks across the four arms. No packet fields,
selected slots, caller frames or preceding-click buffers were therefore
available. Neither the hotbar sorter nor either resync path can be
attributed a click here. These runs leave historical attribution open.

In every arm Ozo and Smeo each had one journal hello, one initial trace
row, one child start and zero relaunches of any kind. Each server log
showed one join per player and only shutdown disconnects. All samples
had positions. Each segment saved checkpoint 1 with a journal identical
to the run journal.

The regular bed and segment locks were held together during each run.
One server at a time listened on loopback for game traffic and RCON.
After each arm the observed runner, server and clients exited, both
listeners disappeared and the locks cleared. Raw output, runs and
checkpoints remain private. One segment per arm cannot establish
reliability, causality, restart durability or acceptance.

## Did Ozo use the correction?

A read-only check of the changed run found a second way for Ozo to learn the new block. Relative to Ozo's publication, Smeo published the correction at +4.608146 seconds. Ozo's first accepted copper sight at the public target came at +10.171528 seconds, 5.563382 seconds later. The observer recorded the running task as autopilot and confirmed a matching sight record. The final stored target was copper in changed and coal in enabled.

The task label marks timing only. It cannot identify which routine requested the observation. The teaching code at this pin stops when it finds the reply and does not branch on its result. Correct final memory therefore cannot establish that the reply changed Ozo's behaviour.

For a feedback experiment, keep the target occluded from Ozo until the decision and verify equal starting coal records across arms. Compare an authenticated correction with no reply, a confirmation and feedback disabled. Count a voluntary recheck separately from a successful direct observation. If Ozo independently sees the changed cell first, label the opportunity lost. A later mining choice needs a separate test because this field supplies no mining goal.
