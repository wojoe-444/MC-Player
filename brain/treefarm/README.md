# brain/treefarm: chop trees, replant, put the wood away

`register(api)` returns `{ name:'treefarm', provides:['treefarm'], start, stop, status, onChat, engine, state, sitesFn }`.
Uses `api.canSee` / `api.ensureLineOfSight`, `api.gotoNear` (nav), the scheduler, `api.depositSmeltables`, `api.safehand`. Writes only `brain/state/treefarm-state.json`.

## Integrator: what to change

1. Add `'treefarm'` to `MODULES` in `brain/index.js`, **before `'routines'`**:
   `['safety', 'chat', 'router', 'excavation', 'nav', 'treefarm', 'routines', 'crafting', 'mining', 'villagers', 'dashboard']`
   (the routines module's `farm status` / `farm routine on` phrases would otherwise swallow "tree farm status"; mine are `tree status` / `tree routine on`, which work in any order).
2. Nothing in `join.js`. A broken module is skipped by `brain/index.js` like the others.
3. The idle routine `treefarm` is registered **on by default** (`defaultEnabled: true`, idle-only, priority FARM). `scheduler.setEnabled('treefarm', false)` or "tree routine off" turns it off. It only ever works known tree farm sites (below); with none known it asks Walter once a day and does nothing.

## What it does

- **Which trees**: natural, full-grown trees only: a log cluster standing on soil with at least 4 logs and natural (non-persistent) leaves next to it. Log cabins, houses, stripped logs and 3-log saplings are never touched. Species: oak, spruce, birch, jungle, acacia, dark oak, cherry, pale oak (mangrove is left alone).
- **Chopping a whole tree**: lowest log first, always from a spot with a clear ray (`api.canSee`; `ensureLineOfSight` walks to a viewpoint on the ground, never digs through leaves or walls). Tall trees: from the ground it cuts what is in reach, steps into the trunk column, and builds a **dirt pillar** under its feet (jump + place) a block at a time, cutting the logs above its head as it rises. Afterwards it digs the pillar away from the top, falling one block each time, and picks the dirt up again. Only blocks it placed itself (recorded in the state file) are ever dug as pillar. Stop, preemption (Walter chatting) or danger while up on the pillar: it comes down first (bounded to 8 s), then the abort goes through. A pillar found in the state at the start of the next run is taken down first.
  **The whole tree goes** (so the leaves can decay: leaves only decay when no log of any tree is within 6 blocks): the flood fill follows every connected log (26 neighbours, so diagonal limbs, branches, 2x2 trunks; up to 400 logs, 12 blocks around). A log hidden behind the tree's **own natural leaves** is uncovered by breaking the one leaf a crosshair would hit first (in reach, in view; the leaf drops sticks/saplings/apples; never anything but natural leaves of the tree, never a wall). A branch beyond arm's reach from the trunk column gets its own pillar in a free ground cell next to it (up to 5 columns per tree; the pillar dirt is picked up between columns). What cannot be done (no dirt, a log shut in behind walls, no standing place) is counted and told: "N log(s) were out of reach".
  **Canopy by hand** (Walter: do not wait for the leaves to decay, stay and break them): once the last log is gone the bot waits half a second for the leaf `distance` values to update and then breaks every natural leaf of the tree that is **doomed** (`distance` 7, i.e. no log of any tree holds it; a neighbouring tree's crown that still has logs is never touched), nearest first, each one only when it is in reach and the crosshair hits it first (line of sight; it walks to a viewpoint on the ground when needed). High canopy is reached from a pillar in the old trunk column (same machinery as the logs; leaves in the way of the jump are broken too), then the pillar is dug away and the dirt picked up. Tool (config `leafTools`, in order): hoe, shears, bare hand (never the axe). A hoe or the bare hand let the leaves drop saplings, sticks and apples; shears only give the leaf block (those are picked up too and put into the wood chest, never kept). Drops are collected every 12 leaves and at the end (radius of the canopy), so no item piles. Leaves it cannot reach (no dirt, no standing place) are left to decay. Replanting happens after the canopy is cleared. `clearLeaves:false` switches this off.
  **Fallback after the felling**: every felled tree is also remembered (state `decay`); 2 minutes later (`decayWaitMs`) the idle routine is due again, walks back, and picks up whatever decaying leaves dropped (up to 3 visits, never later than 25 minutes after the felling), then the usual unload runs.
  Climbing blocks: dirt, cobblestone, netherrack, cobbled deepslate, andesite, diorite, granite or tuff from the bag; if there are none it fetches up to what it needs from the wood chests, and if there is still none it cuts what it can reach and says "no dirt to climb with".
- **Finishing a tree somebody started** (`engine.finishRemnant(ctx, pos)`, Walter 2026-11-11: trees cut only part of the way up, the remaining logs keeping whole canopies alive): the logs at `pos` and everything connected to them, **only when none of them stands on soil** (a tree that is already felled; a living tree answers `gone` and is never started on). The pillar goes up in the free column on the ground under the lowest remaining log, then the same limb, hidden-leaf, canopy-by-hand, descent and drop collection as a whole felling; nothing is replanted (the trunk base is gone) and nothing is put away (the logs stay in the bag for the caller). Returns `{ status: done|gone|busy|danger|full|skipped|error, logs, left, leaves, noScaffold }`. Callers: `S.chopTree` after its ground pass, and the `tidy` step for remnants `brain/leftovers` found. Test: `test/treefarm.remnant.test.js`.
- **Replanting**: a sapling of the same species on every trunk base (a 2x2 dark oak gets four). The spot is stored as pending until the sapling is verified in the world, so a stop or restart cannot lose it; a missing sapling is taken from the wood chests (same species first); with none anywhere the spot stays pending and the summary says so.
- **Spruce first** (Walter: "we need spruce in the tree farm most of all", `config.json` `preferSpecies`, set it to null for none): at a tree farm site every felled tree is replanted with spruce whatever grew there, and groves are planted with spruce (taken from the wood chests if the bag has none; other saplings only as a fallback). In the woods ("chop trees" away from a site) a tree is replanted with its own species. Spare spruce saplings are kept up to 16 in the bag, other species 8.
- **Drops**: logs, saplings, sticks, apples near the tree are walked to and picked up; nothing is left lying around. Saplings and apples from decayed leaves are collected on the next visit to a site.
- **Putting wood away** (nothing is ever thrown away):
  - logs above `keepLogs` (config; 120 at the moment, was 32) in the bag go through `api.depositSmeltables({ force:true })` (furnace input chests, that helper's rules);
  - what that leaves, spare saplings (keeps 8 per species) and sticks (keeps 16) go to the wood chests in `config.json` `storage` (default: the stash chest at -1059,151,2326, then -1064,162,2326);
  - inventory nearly full mid-run: unload; if neither the furnace chests nor the wood chests have room it stops, says so and drops nothing.
- **Work-site chest** (Walter's time-economy rule, FEATURE-REQUESTS "Time economy"): if the bag has a `chest` item and the final chests are more than 40 blocks away, a full bag is emptied into a chest placed (line of sight) 2-5 blocks from the trees instead of walking back. At the end of the job one haul takes everything out to the final chests and the chest is picked up again. The ledger is in the state file; a restart finishes the haul on the next run (the routine counts as due while a work site exists). Walter OK'd temporary chests near the tree farm. With no chest in the bag and a job that far away, the run asks the crafting module for one once (`api.commands.dispatch(owner, 'make a chest')`: its own scheduler task, ingredients and crafting table are its business), returns `retry` (20 s) so that task can run, and continues when it is back; if no chest comes of it the job goes ahead without (`worksite.craft: false` turns the request off). The dispatch text is "make a chest" on purpose: the built-in tool-set `craft` command would swallow "craft ...". Not proven live with the real crafting module.
- **Schedule** (Walter): the idle routine does its regular run about every 45 minutes (`intervalMinutes`, in daytime and only when idle; "chop trees" / "get N logs" never wait for it and a manual run restarts the clock). Follow-up visits in between (take down a leftover pillar, haul a work-site chest, pick up drops where a felled tree stood) chop nothing and do not restart the clock.
- **Safety**: hostile within 8 blocks or health < 8 pauses the run and retries (30 s, 5 times); lava is never in hand while walking; no commands, no teleport, a night coming up ends an idle run after the current tree.

## Empty sites

A known site with no logs and no saplings within 14 blocks of its centre gets a grove planted by the idle routine (walks there, up to 9 saplings 4 apart, quiet, at most every 6 hours per site). The site at -1017,150,2349 is the waypoint `tree farm` in `waypoints.json`.

## Tree farm sites

The idle routine only works **sites**: `config.json` `sites`, sites Walter marks (`tree farm here`, a planted grove: saved in the state file) and every waypoint in `waypoints.json` whose name contains `tree farm`, `wood farm`, `lumber` or `grove`. Radius 40 around each site.
There is **no tree farm near the base yet**: Walter's save has no planted saplings within 300 blocks of -1059/2341 (only natural spruce/birch/cherry/oak woods; the chests hold 64 spruce saplings and 36 spruce logs). `plant a grove` starts one.

## Chat (all through `api.commands`, also `onChat`)

| say | does |
|---|---|
| `chop trees`, `cut down 5 trees`, `get wood`, `get 40 logs`, `gather some lumber`, `fell a tree` (risk high) | manual run, chat priority: sites first, then the woods around me (radius 40); 8 trees by default, `N trees` or `N logs` (stops when N are in the bag) |
| `tree status`, `how is the tree farm` | one-line status |
| `tree routine on` / `tree routine off` | idle routine switch (scheduler flag) |
| `tree farm here` (high) | marks where I stand as a tree farm site |
| `forget tree farm` | clears marked sites (waypoints stay) |
| `plant a grove`, `plant some trees`, `start a tree farm` (high) | plants up to 9 saplings on a grid 4 apart (7 free blocks above), registers it as a site |
| `stop chopping` | cancels the run |

Negations ("don't chop trees") and questions ("how many trees are there") are left to the other modules.

## Config (`config.json`)

`reach`, `minLogs`, `minLeaves`, `maxTreesManual/Idle`, `intervalMinutes` (45), `dayEnd`, `keepLogs/Saplings/Sticks`, `maxPillar`, `scaffold`, `storage`, `takeFromChests` (set false to stop it taking saplings/dirt out of chests), `worksite`, `grove`, `sitePattern`, `sites`.
**Taking items out of Walter's chests**: replant saplings and climbing dirt come from the wood chests. Walter said this is OK (2026-10-26); `takeFromChests: false` would switch it off.

## The lit birch lattice farm (ROADMAP Phase 2 item 4)

Walter's design: a lit, self-sustaining birch farm next to the base, saplings with 3 blocks between them, a torch in the middle of every square, natural trees above ground kept, movable underground later. Code: `layout.js` (pure geometry, no bot), `farm.js` (the bot work), wired into `engine.js` (`engine.farm`) and `index.js` (`api.treefarm`). The old `plant a grove` (spacing 4 grid, no light, any species) still works for ad-hoc groves.

| piece | what it does |
|---|---|
| lattice | sapling every 4 blocks (3 between), a torch at (+2,+2) of each sapling plus a ring round the outside: 20 torches for 4x3, torches 4 apart (3 air between). Worst cell of the farm has block light 10 (saplings grow at 9, nothing spawns at 1+). Default 4 x 3 = 12 saplings. |
| site | `farm.create`: scans the ground round home once (30 blocks), picks the level rectangle (torch ring included) with free soil and 7 blocks of room above every spot, at 6 to 26 blocks from home, **no natural tree, water or lava inside it**, off the base and other farms. No site: says why and what to try. |
| species | `farm.create` picks it (`pickSpecies`): the configured `farm.species` (birch) when the bag holds its saplings or natural leaves of it stand within `leafRadius`, otherwise the first of `farm.speciesFallback` (birch, oak, spruce, acacia, jungle; dark oak needs a 2x2 and is never used) that has either. With no source anywhere it stays on birch and `build` says what to fetch. The choice is stored in the farm record and the site, and planting stays strict to it. |
| saplings | `farm.saplings`: bag, drops on the ground, wood chests, then **leaves of natural trees of the farm species by hand** (shears give leaf blocks, not saplings): at most 10 per tree, 60 per call, nearest tree first, lowest leaves first, line of sight for every break. **No trunk is cut for a sapling.** 5 percent per leaf: a farm of 4 starts from about 80 leaves; after that the farm feeds itself (felled trees drop saplings from their decaying leaves, the engine already collects them). With no leaves of the species in range it says so and what to do. |
| plant / light | `farm.plant` (one species, strict; never another sapling) and `farm.light` (clears the grass in a torch cell first, then `brain/lighting/torches.js` places with line of sight; never stands in the target cell). Underground mode: the same lattice, a dirt block first on a stone floor. |
| upkeep | `farm.tend`: pick up drops, replant every empty spot, relight dark spots. The idle routine does it every 15 minutes (`farm.tendMinutes`) and before every harvest; before a harvest it keeps one sapling in the bag for each tree about to be felled. |
| harvest | `farm.harvest` = `engine.run({farmOnly})`: only trees standing on a lattice spot are felled (pillar, canopy, drops, replant with birch as before); a natural tree beside the farm is never touched. |
| keep natural trees | `farm.naturalPolicy`: natural trees may be felled only while there is no grown tree in the farm and the bag holds under 16 logs (bootstrap), or before any farm exists. `S.chopTree` (autopilot) and the `chop_trees` skill obey it. |
| chat | `build a tree farm`, `tend the tree farm` (new); `tree status` shows the farm line. |
| think-brain | skill `tree_farm {action: build|tend|harvest|saplings|status}` in `autopilot/think.js` (the mind decides when; the observation has a `tree_farm` line); the legacy `grove` and `wood-stock` steps call the same code. |

Tests: `test/treefarm.layout.test.js` (pure), `test/treefarm.farm.test.js` (mock bench). Real server: `tools/treefarm-lab.js` against the trial server (flat world, cheats for setup and `randomTickSpeed`): site pick, 4 + 8 saplings and 20 torches accepted by the server, 12 of 12 lit saplings grow into birch trees at night while 4 unlit control saplings do not, harvest of 3 trees with real physics (pillar, replant, torches survive, natural tree untouched), and leaves-to-saplings with the trunk standing.

Not proven: a farm under a real cave roof (underground mode is geometry and unit tests only), Serene Seasons winter (saplings do not grow in some seasons: check on the live world), bone meal (not used).

## The birch chamber (CIV-10, #726): production underground, opt-in

A player builds an underground chamber with a chest of starter supplies in it. The bot builds a lit birch lattice there, harvests it, replants it, puts the net new logs into the chamber chest and adds lattice blocks while there is room. Code: `chamber.js`. It reuses `layout.js` and `farm.js` in underground mode, and `engine.run` for the felling. It is **off unless asked**: no routine runs until "chamber routine on".

**What the player provides.** The chamber needs a flat floor with a roof above it. Birch needs **9 free blocks above a stone floor**, or 8 above dirt. The room must be at least 5 x 5 of free floor, and 13 x 9 for the first 3 x 2 block. Put one chest in the chamber (on the floor or one block up) with birch saplings, dirt (one per sapling on stone) and torches. A starting bag of 10 saplings, 24 dirt and 48 torches is enough for the first 3 x 2 block, with room to spare. The bot needs an axe.

**How to use it** (chat, all through `api.commands` and `onChat`, matched before the other tree phrases):

| say | does |
|---|---|
| `birch chamber here` / `this is the birch chamber` (high) | Stand inside the chamber. The bot flood-fills the floor from where it stands, counting only cells with a roof, so an opening to the sky is not part of it. It finds the chests (storage), the furniture (beds, tables, furnaces, doors ...) and blocks other players placed (from the placed-block log), and says how big a lattice fits. |
| `build the birch chamber` (high) | Takes saplings, dirt and torches from the chamber chest, lays out the biggest lattice block that fits, puts a dirt block on the stone under each sapling spot, plants birch and lights every square. |
| `work the birch chamber` (high) | One cycle. Tend: pick up drops, replant, relight. Harvest: fell the grown lattice trees with the engine, then replant. Expand when allowed. Deposit. |
| `chamber routine on` / `off` | The idle routine `forestry` (off by default) runs a cycle every `cycleMinutes` (10) while idle. Night does not stop it underground. |
| `birch chamber status` | Blocks, saplings, grown trees, empty spots, torches, the production ledger, and what the next expansion is waiting for. |
| `stop the chamber` | Cancels the running chamber task. A pillar is always taken down first. |
| `forget the chamber` | Forgets the saved chamber. Nothing in the world changes. |

**Rules it keeps.**
- **Builds and zones.** A lattice block covers free floor cells only, so it never covers a wall, chest or bed. It stays `protectPad` (2) blocks away from furniture and outside any `api.privateZones()`.
- **Trees.** It fells only trees that stand on its own lattice spots. A log pillar on stone is not a tree and is left alone.
- **Sapling reserve.** `reserveSaplings` (2) always stays in the bag for replanting. Planting and expansion never use it. Before a harvest, one more sapling is kept for each tree about to be felled.
- **Deposits.** Only net new logs go into the chest. The logs the bot carried in stay in the bag (the cycle's baseline is saved, so a stopped cycle is counted once when it resumes). Saplings above `keepSaplings` (8), sticks above 16 and leaf blocks go into the chest too. It never uses the base wood chests or the furnace chests.
- **Expansion.** A new block is added only when every existing spot is planted, the farm has produced `expandAfterTrees` (2) trees since the last block, and there are `expandMinSaplings` saplings above the reserve plus the torches and dirt it needs. It stops at `maxBlocks` (4) or when the chamber is full. The status line says what it is waiting for.
- **Ownership.** Each dirt block it lifts is recorded per block (`farm.lifted`).

**Isolation.** Chamber farms live in `state.chamber`, never in `state.farms`. The surface farm, the think-brain's `tree_farm` skill and the keep-natural-trees policy are unchanged. Engine runs for the chamber go through `engine.withScope`: chamber chests only, chamber areas only, no work-site chest, and no change to the base routine's clock. Their pending replants and decay visits are tagged `scope: 'chamber'`, and base runs skip them (and the reverse). Food and crops are not touched.

**Status of the evidence.** Proven offline only, with the mock bench in `test/treefarm.chamber.test.js` (6 tests, about 25 s). The tests cover marking and refusals: a sky opening, a low ceiling, a missing chest. They cover the build (stocked only from the chamber chest, dirt lifted, the reserve kept, every square lit, furniture left untouched, state saved). They cover a full cycle: harvest, birch replanted, only net new logs deposited, expansion into a second block that does not overlap the first, a torch in a corner against two walls, and the base state unchanged. They cover expansion refusals, cancelling mid-harvest and resuming, and that the routine is off by default with chat routed to it. **Not proven**: anything on a real server. That includes real growth under torch light underground (the lab proved it at the surface only), pillar timing under a ceiling, and the 30-minute unattended certification the issue asks for.

## Real-physics evidence (`test/bricks-and-treefarm-physics.test.js`, offline, serial, virtual time)

These runs use the production module through `api.commands` ("chop trees", "stop chopping") and its engine. Underneath are the real
mineflayer-pathfinder, prismarine-physics and the real Navigator at its production default (`escalate: true`, so any walk without
`escalate: false` would dig, bridge or pillar).

The world is a grass field with a player's tree plot inside it. A cobblestone wall rings the plot, with one doorway in the east side.
Inside are:
- two natural oaks (5 logs each, with a vanilla-like crown);
- a stone pillar;
- a player's log post topped with persistent leaves;
- a log cabin corner.

The wood chest stands in the yard outside.

The lab models these rules:
- Chests refuse to open, and hang, beyond 4.5 blocks from the eye to the block centre or without a clear ray.
- Digging needs reach and a clear ray to a face (`brain/los.js`), takes hardness and tool time, and logs drop as items.
- Items fall and are picked up with the vanilla pickup box after 10 ticks.
- Leaf `distance` is recomputed after every change.
- Every tick moves under 0.35 blocks, apart from pathfinder recentring.

| scenario | result |
|---|---|
| treefarm 1: "chop trees" in the walled plot | both oaks felled through the doorway, 10 logs picked up, both bases replanted, the doomed crowns cleared by hand (0 leaves left), 6 logs to the wood chest and `keepLogs` 4 kept, no item left lying. 493 ticks, 141 digs (all logs, leaves and the bot's own pillar dirt), 3 places (the pillar). The pillar, post, post leaves, cabin, wall and chest are untouched |
| treefarm 2: the plot walled off by a player | the trees are seen, nothing is dug or placed (71 ticks). Mutation check: an engine without its plain-walk default digs the wall at 14 64 8 and 14 65 8 |
| treefarm 2b: the wood chest boxed in | the harvest goes on, nothing is dug to the chest, no log is dropped; the bot says the chest is out of reach (not "full") |
| treefarm 2c: the chest in reach and in view but the open is never answered (a desync) | the run ends in 651 ticks instead of hanging, keeps the logs and says so |
| treefarm 3: "stop chopping" halfway up the first tree | the stop is clean (off the pillar, no dirt left). The next "chop trees" finishes that tree's floating logs first, replants its base and picks up its logs |

**Bugs the real-physics lab found** (each fix reverted alone fails its scenario):
1. The engine's walks (`goto`, `near` and the fallback `util.gotoNear`) passed no options, so the Navigator escalated: it dug through a
   player's wall to reach the trees. Every engine walk is now plain unless a caller asks otherwise (treefarm 2).
2. `openChest` opened from wherever `near` stopped, 4.86 blocks from the chest centre, which is out of reach. It now steps closer
   (`GoalNear` 2) and checks reach before opening (treefarm 1).
3. There was no timeout on a chest open, so an open the server never answered hung the task forever. Opens are now bounded to 8 s
   (treefarm 2c).
4. A chest the bot could not get to was reported as "The wood chests are full." Now `storageFull` is set only when a chest was opened,
   and the summary says "I could not get into the wood chest at X Y Z: N logs stay in my bag." (treefarm 2b).
5. A stop mid-tree left 3 logs floating with the canopy alive and the trunk base unreplanted, and no later run knew about it. The tree is now
   booked as `S.felling` while it is chopped, and the next run finishes it (`resumeFelling`, at most 3 tries) before anything else
   (treefarm 3).

**Not proven by the lab** (model limits):
- leaf decay and leaf drops (saplings, sticks, apples), growth, mobs, hunger, chunk loading;
- server latency and inventory desync, apart from the one hung open;
- `keepLogs` counts every log in the bag, so logs the bot carried in are not told apart from harvested ones at that step;
- long walks to far sites are now plain too, so a site behind a real obstacle is reported unreachable instead of being dug to.

**Not proven on a live server**: none of this has run against the real server yet.

## Tests

`node --test test/treefarm.test.js test/treefarm.clear.test.js test/treefarm.canopy.test.js test/treefarm.schedule.test.js` (61 tests, ~85 s, helpers in `test/treefarm.helpers.js`: mock bot with jump/fall physics, trees, items that fall, the real `brain/los.js`). Covers tree recognition (houses, stripped, small, persistent leaves), short and 16-tall trees, 2x2 dark oak, no dirt / dirt from a chest, line of sight, replant (timeouts, no sapling, from chest), deposit rules and full chests, danger, abort and crash on the pillar, only-own-blocks descent, lava in hand, idle site rules/quiet/night/due, grove, work-site chest (far, near, recovery), chat phrases, and loading through the real `brain/index.js`.

Real physics: `node --test --test-concurrency=1 test/bricks-and-treefarm-physics.test.js` (11 tests: 5 bricks and 6 treefarm, about 30 s, serial; see the section above).

## Not proven live

The jump-and-place timing (`pillarUp`: polls the position every 25 ms and places when the feet are 1.0 above the start), real item pickup, `bot.dig` on chests/logs and leaf-blocked line of sight are mineflayer/server behaviour the mock only imitates (the physics lab ran `pillarUp` on prismarine-physics offline, not on a server): watch the first tall tree. Only the tree's own natural leaves are ever broken (one leaf hiding a log, then the doomed canopy); a log hidden behind anything else is left (counted as "out of reach").
