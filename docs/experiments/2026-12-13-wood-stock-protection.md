# Carry tree refusals into timber fallback walks

The chopper rejects an entire connected group if any log is protected.
When it cut nothing, wood-stock rebuilt its destination list from the grove,
loaded logs and memory. It could walk to the rejected group, scan it again
and mark the area unreachable for 30 minutes. The stock job now skips just
the refused coordinates for the rest of that invocation. Later scans still
check protection independently. Harvest targets and scoring are unchanged.

## Serial offline replay

Run `node --test --test-concurrency=1 --test-name-pattern="wood-stock returns" test/autopilot-movement-waste.test.js`.
For the baseline use the same fixture against production code at a799441,
reading the distance diagnostic before the new travel assertion fails.

Start each refill with 11 logs at work. A protected grove stands west and a
single four-log trunk grows east behind a wall. Walk back to work, craft
planks from the received quantity and deliver them. Lose one drop on the
second trip. Advance virtual time 31 minutes before the third refill.

| Three refills | Baseline | With refusal reuse |
| --- | ---: | ---: |
| Horizontal blocks including returns | 130.6 | 98.8 |
| Navigation calls | 11 | 9 |
| Logs cut / collected | 12 / 11 | 12 / 11 |
| Planks delivered | 44 | 44 |
| Ending logs / planks | 11 / 0 | 11 / 0 |

The middle trip already skipped the grove via the failed-walk cache.
The original fourth request skipped all protected wood. A [later regression test](2026-12-13-wood-stock-protection-review.md) showed that one scouting walk can reveal other timber. The job now allows that walk when all candidates are protected.

## Limits and falsifiers

This exercises the production picker with an assistant step list, stock
action, navigation, physics, pickup, inventory counts and crafting logic.
The fixture simulates drops, regrowth, recipe clicks and deliveries. It
calls the picked action directly and does not measure scheduler cooldowns,
live latency or fewer jobs. No gain is expected when the first scan yields wood.

A skipped waypoint could have revealed another tree outside the fallback
candidate list. Reconsider if a scarce layout loses usable yield this way,
if rights change mid-job and the delay matters, or if matched deliveries
and stock require more total travel. The four-walk limit still applies,
so another candidate can take a freed attempt.
