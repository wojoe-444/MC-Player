# brain/expansion: expand the underground home (CIV-14, #734)

One new room and the corridor that joins it to the home chamber a human made (C1). The bot digs from the floor, lights every floor cell as it
opens, stops before anything unsafe or anyone else's, then checks the result in the world and walks home. Roadmap #725.

`register(api)` returns `{ name:'expansion', provides:['expansion'], start, stop, status, onChat, engine, state }` and sets
`api.expansion = { owns, snapshot, setHome, define, run }` and `bot._expansion = { owns }`. Loaded from `MODULES` in `brain/index.js` (after
`foodplot`). Writes only `brain/state/expansion-state.json`.

**Opt-in only.** There is no routine: nothing digs until someone says "dig the underground room". A plan on its own digs nothing.

## Usage (chat, also through `cmd.txt`)

| say | does |
|---|---|
| `underground home from <x1> <y1> <z1> to <x2> <y2> <z2>` | the home chamber: the **inside** of the room (its air), `y1` = the floor you stand on. Three more numbers set the anchor (where "home" is, default the middle of the floor) |
| `underground room from <x1> <y> <z1> to <x2> <z2> [height <h>]` (high) | plans the room: the inside, `y` = the floor you stand on (has to be the home floor), height 2 to 4 (default 3), at most 9x9. Answers with the corridor, the torches and the first hazard it would stop at (if it can see one already) |
| `underground room plan` | read-only: blocks to dig, cells already open, cells not loaded, torches, the first hazard |
| `dig the underground room` (high) | runs it (also `build`, `carve`, `resume`, `continue`, `start`) |
| `stop the underground room` | cancels the run |
| `underground room status`, `how is the underground room` | one line: cells open, torches, where it stopped, the last check |
| `forget the underground room` | drops the plan (what is dug stays dug) |

What the chamber has to supply: a pickaxe and enough torches for the plan (the plan says how many). Nothing else. Blocks are never placed except
torches on the room's own floor.

## What it does

- **Plan** (`plan.js`, pure): the corridor is 1 wide and 2 tall, the shortest straight or L-shaped path from the home cell nearest the room to the
  room cell nearest home, at most `maxCorridor` (24) long. The dig order is the corridor outward, then the room breadth-first from its entry, so
  every column is dug from a column that is already open (its *parent*). Torch cells are a greedy cover. Every floor cell is within
  `14 - minLight` steps of a torch, counted through the plan's own cells (light does not go through walls). `minLight` is 8.
- **Digging a column**: the whole column is checked first (a hazard beside any of its blocks stops the run before the column is touched),
  then the head-height block, then the feet block, both from the parent, then higher blocks from the parent when it can see them, else from
  inside the column (no pillars, never above the plan). Line of sight to every block (`routines/los`) **and** a clear ray from the eye to the
  block's centre, where `bot.dig(block, true)` looks (head block first is what makes the feet block's centre visible, as a player tunnels).
  The lowest-tier pickaxe, every drop walked over (or picked up from the next cell when the item's own cell is not open to head height yet).
  Every opened cell is written to the state file at once.
- **Walks are plain**: every go-to of this job passes `escalate: false`. `api.tryGoto` is `nav.goto`, which otherwise digs, bridges or pillars
  its way to a goal it cannot path to (`brain/nav/reach.js`). A blocked way home fails and is reported; it is never tunnelled.
- **Light**: as soon as a torch cell's column is open, a torch goes on its floor, placed from a neighbour. The run does not start without enough
  torches for the whole plan, so it never digs what it cannot light.
- **The check before every dig** (`plan.checkCell`, run again right after the walk): the block must be natural rock or soil (`NATURAL`, plus
  `extraDiggable`), not liquid, not a falling block, not in a `noDig` circle (unless an `allow` box names it), not in a `protectedBoxes` box, not
  in another job's space. Its six neighbours must hold no liquid and no falling block above it. Outside the plan and the home chamber there must
  be no open space (a cave, a hole under the floor) and no built block, except the home chamber's own shell. Breaking the block must not join
  an air pocket that is open to any of those. A closed-in pocket inside the plan is adopted as part of the room. **On any failure the run stops
  before that block** and says what and where. Nothing past it is dug. If the stop leaves the bot inside the corridor or room (a dead end
  beside the lava or cave), it walks back to the home anchor (`halt.walkedHome`). Saying "dig the underground room" again checks it again.
- **Verification** (`plan.verify`, from the world, never from flags): every planned cell open, the floor solid under every column, the light
  from the torches actually standing there (no dark floor cell), the room's real size, and a walkable route (feet and head open, solid floor)
  from the room's centre to the home anchor. Then the bot walks home and must arrive. One line reports it: "Underground room done: 5x5, 3 tall,
  corridor 3 long, 1 torches, every floor cell lit; walked back home (8 steps)."
- **Bounded**: at most `maxActionsPerRun` (120) world actions and `maxRunMs` (5 min) per run. A capped run asks the scheduler to continue
  after `continueAfterMs`, at most `maxContinues` (12) times, then pauses and says so.
- **Safety and the agreed rules**: a hostile within 8 or health under 10 pauses it (retry every 30 s, give up after 5). The hand never holds
  lava while walking (shared `safehand`). Line of sight for every dig and placement. Nothing is ever dropped: a bag with fewer than 2 free slots
  stops the run with one line. Cancelling stops the walk and the dig at once (`abort()`: `stopNav`, `bot.stopDigging`).

## Ownership

- The plan owns the cells it opens (the room's and corridor's air), nothing else: walls, floor, ceiling and the home chamber stay whoever's
  they are. `owns(pos)` answers that.
- **Agreed zones** (`brain/state/zone.json`): a plan with a cell outside `workZone`, in a `noDig` circle without an `allow` box, or in a
  `protectedBoxes` box (config) is refused when it is made. Cells the food plot owns or the provenance ledger files under another space id are
  refused too. The ledger (`brain/ledger`) files every dig and torch under `room-<x0>.<y>.<z0>` (the run is wrapped in `scope.within`), and
  making the plan claims the room box and the corridor.

## Files and tests

`plan.js` (pure), `engine.js` (the work), `state.js`, `index.js`, `config.json`, `meta.json`.
`node --test test/expansion.plan.test.js test/expansion.test.js` (17 tests, about 2 s). Mock rock world with a C1-shaped chamber in
`test/expansion.helpers.js`. The plan tests cover the corridor, the dig order, the torch cover, refusals, every stop reason of the check,
pockets and verification. The engine tests cover:

- the full build: 81 blocks, 1 torch, verified, walked home, every drop picked up;
- an L corridor to a 4-tall room;
- lava behind a wall (stops before the block, finishes once filled);
- a cave beside the corridor, gravel in the ceiling, and a closed pocket (adopted);
- somebody's planks in the room, and a brick-walled home whose doorway a human opens;
- zones and claimed space;
- a stop mid-dig and a restarted engine (no cell dug twice);
- the action budget and danger;
- a missing pickaxe, too few torches and a full bag;
- loading through the real `brain/index.js`. The phrases also route to this module with every brain module loaded.

### On real pathfinder and physics

`test/settlement.chamber-physics.test.js` (scenario 3) runs the engine in the ladder lab (`tools/ladderlab/world`: real prismarine blocks,
real `mineflayer-pathfinder` with digging off, real `prismarine-physics`, virtual time) with the production nav default (`escalate: true`), the
real `brain/los` line of sight and the lab's dig and placeBlock (4.5 reach, ray to the target). A 3x3x3 room and a 5-long corridor: 37 blocks
dug, one torch on a floor top face, verified, walked home through the new 1-wide corridor. Lava beside the corridor, and an open cave
pocket beside it, stop before that column (4 blocks dug) and the bot walks home. A player who walls the corridor shut behind the bot gets a
plain failed walk home, a failed check and no dug wall. Every physics tick moves under 0.35 blocks. It found four bugs, each with a
test that fails without its fix:

- the walks escalated (the job's go-tos had no `escalate: false`): with the corridor walled shut, the old engine dug through the player's two
  cobblestone blocks to get home and then reported the room verified;
- the feet block was dug first, so `bot.dig` looked at its centre through the head block still in front of it (the lab refused it: "a block
  that did not break"); also the third block of a room column from the corridor;
- a hazard stop left the bot standing in the dead end beside the lava or cave;
- with the head block first, a hazard beside the feet block would have left a half-open column (and its drop) against it: the whole column is
  checked first.

## Not proven

Everything above is offline (mock world or the lab, no server). Not yet checked on a server:

- `bot.world.raycast` through placed torches (the lab's raycast skips blocks without collision shapes, as prismarine-world does);
- a torch placed with `placeBlock` on a floor's top face underground (the lab's model of it passes);
- the real pickup range for drops picked up from the next cell (the lab puts drops straight in the bag);
- `bot.stopDigging` mid-dig;
- pathfinder walks inside a freshly dug 1-wide corridor on a server (the lab's walks pass);
- the light the torches really give (verification computes it from where the torches stand and ignores light round corners from above, so it
  can only under-report).

Not built: stairs (the room must be on the home floor), more than one room per plan, sealing a hazard instead of stopping. Certification (#725:
a bounded played demonstration on an isolated server) is still pending.
