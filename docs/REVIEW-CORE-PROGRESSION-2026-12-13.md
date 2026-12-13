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

## Split stone and worn picks through #711

Run `node --test --test-concurrency=1 test/worn-pick-prep.test.js` with the
same NODE_PATH as above. Each ordinary run starts at home with two stone
picks at two uses each, two cobblestone, two cobbled deepslate, six sticks,
16 logs, a table, a furnace and an established ladder mine. The real picker
first tries restock and finds no chest. The rows below start after that miss.

| Tunnel condition | Next steps | Inventory result |
| --- | --- | --- |
| Stone only | iron, tool-kit | Four cuts bring cobble to six. Two fresh picks, two deepslate left. |
| Deepslate only | iron, tool-kit | Four cuts bring deepslate to six. Two fresh picks, two cobble left. |
| Two of each | iron, tool-kit | Four of each after mining. Two separate recipes leave two usable picks and one of each material. |
| First approach blocked, then stone | iron, iron, tool-kit | Zero cuts on the first attempt, four on the second, two fresh picks. |
| No drops collected | iron, tool-kit | Both picks break. The kit crafts a wooden pick and the picker selects stone next. |
| Approaches blocked throughout | iron four times | Zero cuts, both worn picks and both partial stacks unchanged. |

`spareTools()` counts names and pools materials. Neither partial stack
funds a pick by itself, but `S.toolFor` still selects the worn picks for
stone and deepslate. Those last four uses supplied the replacements.
Keep iron eligible. A stricter gate would remove the observed recovery
path, and the blocked case established no reachable alternative.

The probe runs `G.step`, the iron plan, `M.tunnel`, cell clearing, tool
selection, the craft planner and Mineflayer recipe lookup. It simulates
movement, approach success, damage, pickup and recipe inventory deltas.
The clock advances 16 seconds between decisions. There is no exposed ore.
The probe checks the next picker decision after two usable stone picks
or a wooden pick and caps the run at five dispatches.
It does not establish live drop rates, successful gathering after the
wooden craft, indefinite stalling, or expedition delivery.

### Mixed drops compared with #712

With the table in reach, the mixed run at f66d2d3 dispatched tool-kit
twice. The first craft used three deepslate and the second used three
cobblestone. The revised run dispatches tool-kit once. Both runs make two
craft calls and two recipe transfers, walk zero times, retain two sticks
and all 16 logs, and select iron next. Calls to ensureTable fall from two
to one. Each successful kit dispatch sets a 1,000 ms cooldown. The second
dispatch no longer has to wait for the first cooldown. The fixture's
16-second advance is synthetic and gives no wall-clock speed estimate.

The extra recipe needs a verified first pick, an intact second material,
two sticks already in the bag and a nearby table. It cannot walk, place a
table, make ingredients or retry. If the first craft reclaimed a portable
table, the spare can still take another turn. A failed second transfer
leaves the first pick and triggers the ordinary 60-second failure cooldown.
The test checks the next iron decision only, without running another trip.

## First verified delivery with three cobblestone

Run the worn-pick suite above. The delivery cases start an iron mission
at home with one fresh pick, three cobblestone, six sticks, 16 logs, 48
torches, 20 coal, no iron and an established shaft with one exposed ore.
Only the starting pick differs. Both miss restock and spend the last
three cobblestone on one stone pick in the second action.

| Starting pick | Actions 3 and 4 at 1a05253 (#713) | Actions 3 and 4 after change | Verified ingots by action 4, before / after |
| --- | --- | --- | --- |
| Diamond | iron, iron-smelt | iron, iron-smelt | 1 / 1 |
| Netherite | light-home, home | iron, iron-smelt | 0 / 1 |

The kit counted netherite but the departure check omitted it. Crafting
removed the material fallback. Departure now also accepts two picks that
meet the kit's durability and tier checks. With no stone left, a two-use
netherite or stone pick in this pair fails that check, as does replacing
the spare with gold. Eleven torches still block departure. The original
worn-pair recovery and the separate underground revisit check are unchanged.

The test runs four real goal steps including recipe selection, gathering,
return, fuel planning, smelting and shipment accounting. The stone pick
mines the ore. One coal and one raw iron leave the bag and one ingot
arrives at home. Withholding the ingot after furnace output gives zero
credit. Movement, visibility, digging, inventory transfers and furnace
output are synthetic. The clock advances 16 seconds between actions.
This measures two diverted actions within a four-action window,
with no estimate of prevalence, permanent blockage or live time saved.

## Other risks noted, not verified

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
