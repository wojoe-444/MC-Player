# Mixed stone stock before the first furnace

The 1.21.6 recipes available to the crafting skill use a single material
per item. A total across cobblestone, cobbled deepslate and blackstone
can therefore admit a step that cannot make any of its missing products.
The picker now sums stacks by material. It keeps the three-block minimum
for tools and admits a missing sword with two matching blocks within
that total. The furnace needs eight matching blocks.

## Offline comparison

Run from the repo root in PowerShell with the existing dependencies.

    $env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
    node --test --test-concurrency=1 test/stone-stock.test.js

The fixture calls G.pick and runs the selected step once per delivery.
The control restores the old eligibility for this two-step profile and
fixed station. Both use production skills, contracts and recipe data.
The simulated bot starts with seven sticks. Deliveries list additions in
order of cobblestone, cobbled deepslate and blackstone.

| Delivery | Original | Revised |
| --- | --- | --- |
| 1, 1, 1 | Three rejected tool crafts | No start |
| 6, 1, 1 | Three tools | Three tools |
| 5, 0, 0 | Rejected furnace craft | No start |
| 2, 0, 0 | Furnace | Furnace |

Both finish with one stone pickaxe, axe, sword and furnace, two sticks
and two blackstone. Four step starts fell to two and eight top-level
craft calls fell to four. The workbench stayed in reach throughout.

The fixture supplies inventory changes and applies recipe deltas locally.
It does not measure mining, missed drops, walking, server timing, cooldowns
or the alternative work a broader profile might choose. A partially
affordable tool set can still trigger unsuccessful individual crafts.
Gathering thresholds, dispatch, permissions and outcome accounting are unchanged.

The test also checks all 512 mixtures with zero to seven blocks of each
material and no furnace. Stone gathering remains eligible in every case.
At 22 blocks total, at least one of the three materials must supply eight.
This checks eligibility only. A profile must allow gathering and the bot
still needs a reachable source.
