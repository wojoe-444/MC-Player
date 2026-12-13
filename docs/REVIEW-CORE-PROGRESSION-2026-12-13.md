# Review: core progression through #706 (stone tools, furnace, iron preparation)

Offline review of `goals.js` and `plan.js` as one picker. No server or live state.
Probe: `test/review-torch-wood-reserve.test.js`.

    $env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
    node --test --test-concurrency=1 test/review-torch-wood-reserve.test.js

## Finding (verified offline): torches burns its own wood reserve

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

Smallest remedy: count the fuel in the reserve. Pick the largest `n <= 6` with
`n + ceil(n / 1.5) + 1 <= logs - 8` and pass `{ keepFuelLogs: 8 + n }`; skip the
smelt when `n` is 0. Then flip the probe's `todo`.
Transferable lesson: a reserve check must cover every consumer of the same
stock in a call, not only the named input.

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
