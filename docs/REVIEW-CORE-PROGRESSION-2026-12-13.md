# Review: core progression through #706 (stone tools, furnace, iron preparation)

Offline review of `goals.js` and `plan.js` as one picker. No server or live state.
Probe: `test/review-torch-wood-reserve.test.js`.

    $env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
    node --test --test-concurrency=1 test/review-torch-wood-reserve.test.js

## Before the fix

The `torches` step (plan.js) smelts `min(6, logs - 8, count)` logs into charcoal
"to keep a wood reserve: the last logs are the next pickaxe". `S.smelt` is called
without `keepFuelLogs`. With no coal, charcoal or planks in the bag, `S.fuelPlan`
then burns the same logs as fuel (`ceil(n / 1.5) + 1`).

| Logs before | Input | Fuel | Logs after | Torches |
| --- | --- | --- | --- | --- |
| 12 | 4 | 4 | 4 | 16 |
| 13 | 5 | 5 | 3 | 20 |
| 14 | 6 | 5 | 3 | 24 |
| 20 | 6 | 5 | 9 | 24 |

Sticks were supplied. Without sticks the torch crafts take another log.
It is bounded (it stops at 24 torches), but it repeats: `wood-stock` refills to
48 wood units (12 logs), `torches` then cuts back to 3 or 4 while under 24
torches. Iron needs 12 torches, and the expedition's preparation (`shortWood`,
ladder logs) needs logs. When trees are protected and `wood-stock` fails, the
bot can sit in preparation with 3 or 4 logs.

## After the fix

The picker budgets input, the minimum fuel load and one extra log if sticks
are short. The furnace rechecks stock before loading and caps the usual
spare fuel item. The reserve spans all log species, while input and fuel
must each exist in sufficient quantities of their selected species.

| Logs before | Input | Fuel transferred | Logs after | Torches |
| --- | --- | --- | --- | --- |
| 12 | 2 | 2 | 8 | 8 |
| 13 | 3 | 2 | 8 | 12 |
| 14 | 3 | 3 | 8 | 12 |
| 20 | 6 | 5 | 9 | 24 |

With 12 logs and no sticks, the simulated craft made four torches and
kept eight logs. With four planks available as fuel and sticks supplied,
it made 16 torches. Losing a log on the approach cancelled the 12-log
case before either transfer. The watchdog test now supplies 20 logs so
it still exercises a six-item furnace wait.

The fixture charges all fuel transferred and simulates stick crafting.
It cannot establish live fuel returns, resource availability or trip
completion. Smaller batches can require another wood refill before the
bot reaches 12 torches. The reserve applies to this charcoal batch.
Other consumers and inventory changes during transfers remain separate.

## Risks noted, not verified

- `spareTools()` (iron gate, plan.js) counts pickaxes by name, including worn
  ones, and pools cobblestone and cobbled deepslate. `tool-kit` uses usable picks
  and one material. `test/worn-pick-prep.test.js` asserts that iron is still due
  with two 2-use picks and 2 + 2 mixed stone. Blocking iron there alone would
  deadlock: `stone` is not due with stone tools and a furnace in the bag, so no
  step gathers a matching third block. A fix needs both changes together.
- `plan.js` stone counts omit blackstone; `goals.js` includes it. This is rare in
  the overworld.
- `stone-tools` admitted by the sword path still tries the pickaxe and axe
  crafts, which can fail. #706 documents this; it is bounded by cooldowns.
- The project-field gate in `goals.js` `allowed()` counts only `cobblestone`
  for `stone-tools` and `furnace`.

## Limits

Synthetic inventory and furnace window; `S.craft` for torches and
`S.ensureFurnace` are stubbed. No mining, walking, server timing or real tree
permissions. The wood-stock / torches cycle is inferred from the need()
thresholds, not run.
