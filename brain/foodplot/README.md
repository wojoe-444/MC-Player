# brain/foodplot: renewable underground food (CIV-11, #727)

One crop, carrots, grown in a chamber a human prepared. The bot builds the beds, keeps one water source in the middle, harvests ripe carrots
and replants at once, stores the food the plot made in the plot's chest and keeps the seeds for the next cycle. It grows the plot a ring at a
time once the plot has paid for the new cells. Carrots because the harvested item is both the food (eaten raw) and the seed: no furnace,
no crafting and no second input.

`register(api)` returns `{ name:'foodplot', provides:['foodplot'], start, stop, status, onChat, engine, state }` and sets
`api.foodplot = { owns, snapshot, define, run }` and `bot._foodplot = { owns }`. Loaded from `MODULES` in `brain/index.js`, **before
`routines`**, because the farm routine's "harvest" phrase would otherwise take "harvest the food plot". Writes only `brain/state/foodplot-state.json`.

## Usage (chat, also through `cmd.txt`)

| say | does |
|---|---|
| `food plot from <x1> <y> <z1> to <x2> <z2>` (high) | sets the plot. `y` is the **soil layer**: the blocks that become farmland. The crops stand at `y + 1`. Six numbers (`x1 y1 z1 to x2 y2 z2`) work too and use the lower y |
| `food plot here` (high) | a 9x9 plot centred where I stand, soil = the block under my feet |
| `food plot chest at <x> <y> <z>` | the plot's chest (otherwise the nearest chest or barrel within 4 blocks of the zone, from one below to three above the soil) |
| `tend the food plot`, `harvest the food plot` (high) | one run now |
| `expand the food plot` (high) | grow by one step now, skipping the wait for a full harvest; seeds and room are still required |
| `food plot routine on` (high) / `off` | the idle routine (**off by default**) |
| `food plot status`, `how is the food plot` | one line: cells growing, water, net food made, stored, chest change, what it needs |
| `stop the food plot` | cancels the run |
| `forget the food plot` | drops the plot (the carrots stay) |

What the chamber has to supply: the zone, light (level 9 or more at the crop cells, or carrots do not grow), a hoe, carrots to plant (in the
bag or in the plot's chest), a chest, and either dirt (for a stone floor) or a dirt floor. A water bucket is optional. Without one the plot
farms dry, which is slower, and says so once.

## What it does

- **Layout** (`plan.js`): the cells of the zone within 4 blocks of the water cell (the water cell is an existing water source in the zone at
  the soil layer, else the centre), in rings: ring 1 first (its four sides wall the water in), then outward. A 9x9 zone holds 80 cells. Dry
  cells further out are left out (`hydratedOnly`).
- **Building a cell**: air at the soil layer over a solid floor gets a dirt block (placed from a neighbouring cell, never from inside the cell),
  dirt, grass or path gets the hoe, farmland gets a carrot. Every step is verified in the world (a `placeBlock` timeout that worked counts).
  Coarse or rooted dirt and stone are never dug out. A dark cell, another crop, a torch or any other block means the cell is not used.
- **Water**: once ring 1 is built, a water bucket from the bag goes into the water cell (looking at the floor's top face). Only when the floor
  and the four sides are solid, so the source cannot run over the beds. On a dirt floor the plot's own dirt in that one cell is dug out first
  and the dirt is picked up.
- **Cycle** (one run): harvest every ripe carrot of the plot. Each spot is written to the state file as *pending* before the pickup and stays so
  until a carrot is verified back in it. Replant at once. Put lost spots back into production. Expand if earned. Build up to the target. Bank the
  surplus.
- **Net food** (the ledger in the state file): `harvested` counts the carrots actually picked up (the bag's change, not a guess); `planted`
  counts verified plantings. **Net food made = harvested − planted.** Supplied carrots never count: a plot that only gives back its seed has
  made 0, however many carrots it was given. The chest is observed on every opening (`chestBaseline` at the first opening, `chestLast` since),
  so the status line shows the chest's real change too.
- **Banking**: only carrots go into the chest, and never more than *net made − already banked* (so the supplied stock is never banked as
  surplus). The bag keeps the replant spots, the cells still to build, the next expansion step and `keepSeeds` (4). Carrots are taken out of
  the plot's chest only to plant (`withdrawn` in the ledger); nothing else is ever taken.
- **Expansion** (`plan.expansion`): +`expandStep` (8) cells when the current size is fully built, every cell has been harvested once at
  this size (`minCyclesBeforeExpand`), the plot has made at least as many carrots net as the new cells need, the bag holds those seeds, and
  the zone has room (`maxCells` 80).
- **Routine**: idle-only, priority `FARM`, checked every minute. Due when the interval (`intervalMinutes`, 10) has passed **and** there is
  work: a pending spot, cells still to build, or `minRipe` ripe carrots. With the plot out of loaded range it visits every
  `farIntervalMinutes` (60). Idle runs are quiet. They speak only when the plot grows, and once per 6 hours about a missing input, missing
  water or a full chest. Manual runs answer with one line.
- **Bounded**: at most `maxActionsPerRun` (160) world actions and `maxRunMs` (5 min) per run; the next run carries on.
- **Safety and the agreed rules**: a hostile within 8 or health under 8 pauses it (retry every 30 s, give up after 5); lava is never in hand
  while walking (shared `safehand`); line of sight for every dig, placement, hoe use, pour and chest; nothing is ever dropped (a full bag
  stops the run).

## Ownership

- The plot owns its **soil layer and the crop layer** inside the zone, nothing else. The floor under the beds, the walls, the torches and the chest stay whoever's
  they are. `owns(pos)` answers that for other modules. The farm routine (`brain/routines`) does not harvest ripe crops the plot owns. The
  autopilot's `tend` step does not adopt the plot's farmland to sow wheat on it.
- **Agreed zones** (`brain/state/zone.json`, the file the autopilot obeys): a plot whose centre is outside `workZone` is refused; cells inside
  a `noDig` circle are left out (a harvest is a dig) unless an `allow` box covering them has `blocks` matching `carrots`, e.g.
  `{ "x0": 0, "x1": 8, "y0": 60, "y1": 61, "z0": 0, "z1": 8, "blocks": "^carrots$" }`.
- Another crop, a torch or a block in a cell already in production takes the cell out of the plot (`lost`); it is never broken.
- The ledger (`brain/ledger`) files every dig and placement under the space `food-<x0>.<y>.<z0>` (the run is wrapped in `scope.within`), and
  defining the plot claims that box.

## Files and tests

`plan.js` (pure), `engine.js` (the work), `state.js`, `index.js`, `config.json`.
`node --test test/foodplot.plan.test.js test/foodplot.test.js` (17 tests, about 30 s, mock chamber in `test/foodplot.helpers.js`): layout,
cell needs, reserve, net food and expansion rules. The tests also cover a raised-bed chamber built, walled and watered and then four cycles
with three expansions and a chest that holds exactly the net food made. Further tests cover a seed-only plot banking nothing, a dirt floor
with and without a bucket, missing inputs, foreign crops, torches, stone and dark cells, `noDig` and `allow`, and a stop between a harvest and
the pickup followed by a restarted engine. Then the action budget, danger, the opt-in routine running seven unattended cycles through the
scheduler, the farm routine leaving owned carrots alone, and loading through the real `brain/index.js`.

## Not proven

Everything above is offline (mock world, no server). Not yet checked on a server: `bot.activateBlock` with a hoe turning dirt into farmland,
`activateItem` with a water bucket aimed at the floor's top face, real carrot drop counts and pickup, `block.light` underground, trampling while
walking the beds, and how long a lit underground plot takes to ripen. Certification (#725: a bounded unattended demonstration in an approved
isolated trial) is still pending.
