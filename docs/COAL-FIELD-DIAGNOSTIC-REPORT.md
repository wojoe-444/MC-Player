# Coal survey diagnostic field report

Three arms passed. Changed failed because the timed hotbar sorter sent
four inventory packets during Smeo's survey. The new observer identified
the caller directly in this run. The earlier two clicks in the
[historical report](COAL-FIELD-REPORT.md) remain unattributed.

## Design and results

The [predeclared protocol](COAL-FIELD-DIAGNOSTIC-PROTOCOL.md) was the only
addition to 7c1a676 before play. All runs used clean local commit
2c99d01542df74c2384475e7f1952321b8d81208 with observer #582, the dry-run
fixture f746331bb4133283fa99b9cc60791ca59027a120 and the unchanged
[standard judge](COAL-FIELD.md). Each arm used a new disposable dev-01
campaign, once, in table order. The saved judge inputs reproduced every
verdict on replay.

| Arm | UTC run suffix | Seconds | Verdict (exit) | Samples per player / last second |
| --- | --- | ---: | --- | --- |
| enabled | 20261213-035026 | 183 | Pass (0) | 57 / 182.5 |
| disabled | 20261213-035407 | 183 | Pass (0) | 44 / 183.0 |
| decline | 20261213-035753 | 183 | Pass (0) | 41 / 180.1 |
| changed | 20261213-040147 | 180 | Fail (1) | 47 / 173.2 |

Serial prechecks passed 38 of 39 tests. The two-process board module
test failed. Output filtering lost the assertion detail, so the cause
remains unresolved. There were no retries. The field journals below
establish what happened in these campaigns only.

## Opportunity and response

At the relevant Smeo fallback in each arm, health and food were both
20, the player was within the public radius, carried a pick and no fuel,
and had no known coal site. All 158 recorded permission readings across
both clients were false. No trace reported an error or overflow.

- **Enabled.** Relative to Ozo's publication record, Smeo started the
  walk at 4.453 s, arrived at 9.612 s, checked coal again at 9.614 s
  and published confirmed at 9.816 s. No survey interaction was recorded.
- **Disabled.** After seeing coal, Ozo reached a fallback with 12 fuel
  at 25.233 s from the field start. Smeo reached a matching fallback at
  26.891 s. Both hooks were absent. Only the two greetings were written.
- **Decline.** The saved learner policy was decline. At 0.379 s after
  publication Smeo's fallback read sequence 3 with the lead available.
  Neither control showed a learner survey dispatch, goal, reply or
  receipt. The final block remained coal in both.
- **Changed.** The journal contained the coal lead at sequence 3 and
  corrected at sequence 4. Smeo started walking 5.556 s after Ozo's
  publication record, arrived at 9.033 s, first saw copper at 9.035 s
  and published at 9.085 s. Both trips had a fresh post-arrival sight.
  In each, the isolated learner memory agreed with final terrain and
  the checkpoint receipt matched the world, learner, target, lead tick
  and public reply.

## Why changed failed

All four outgoing window_click packets occurred during board.teaching,
before arrival, with window 0 and selected hotbar slot 3. The first
packet had no preceding clicks in the observer's three-second buffer.
Changed-slot counts describe the packets, not server acknowledgments.

| ms after goal | Slot | Mode | Button | Changed slots | Recorded caller |
| ---: | ---: | ---: | ---: | ---: | --- |
| 2436 | 36 | 2 | 1 | 2 | S.sortHotbar |
| 2561 | 36 | 2 | 2 | 2 | S.sortHotbar |
| 2685 | 40 | 2 | 6 | 2 | S.sortHotbar |
| 2921 | -999 | 5 | 2 | 0 | S.sortHotbar via resyncLight |

The first stack includes the 30-second timer in
[skills.js](../brain/autopilot/skills.js#L1155). All three swaps came
through line 1148 and the click wrapper at 1096. The last stack links
line 1151 to light at 1097. This identifies the sorter's own resync.
There was no Ozo survey goal. The interaction check takes precedence.

A separate timing condition also went unmet. The runner saw journal
sequence 3 and verified one replacement before Smeo's first sight.
Relative to Ozo's client-side published marker, submission was at
-219 ms and replacement ran from -84 to -83 ms. The judge requires
replacement to start after that marker. The journal was already visible
while the client was still recording publication. Ozo's client continued
to log coal around +7.31 s and logged copper at +9.33 s. The timing
evidence cannot support a clean changed-arm pass.

## Continuity and isolation

Each arm had one greeting and one initial trace per player, no restart,
and only end-of-segment disconnects in the server log. No timeout or
rejoin appeared. Samples leave the last 6.8 seconds of changed uncovered.
Each segment stopped on time and saved checkpoint 1. Each checkpoint
journal matched the run journal byte for byte.

The normal guarded bed and campaign locks were observed together.
Game and RCON listeners used loopback. After each run the locks cleared,
the clients and server exited and the listeners disappeared. The bed
was released. Private run records and campaign checkpoints remain local.
One trial per arm cannot establish frequency, causality or restart durability.
