# brain/bricks: stone brick orders (CIV-22, #737)

Opt-in. Nothing runs until Walter names the chests and opens an order.

```
bricks input 10 64 -3      the stocked input chest: stone or cobblestone (naming it here is permission to take them)
bricks output 12 64 -3     where the bricks go; the order is read from this chest
bricks furnace 11 64 -3    an existing furnace, needed only for cobblestone; the bot never places one
bricks fuel 13 64 -3       optional: a chest of coal or charcoal (naming it is permission); otherwise the bag's coal or charcoal
bricks order 64            open an order: keep the output chest at 64 stone bricks (default 64)
bricks status | bricks stop    (stop closes the order)
```

Each cycle: read the output chest (stop at the target or when it is full), size the batch to the gap in whole crafts (4 stone make 4
bricks, at most `batch` 16), take only that much input (stone before cobblestone, so no fuel is burnt when stone is there), smelt the
cobblestone at the configured furnace, craft the bricks in the bag's 2x2 grid (`noTable`: never a crafting table) and store them.
The order can land up to 3 over the target (one craft makes 4).

**Net output** is what this job crafted and the output chest gained, both read back from the world. Bricks the bot already carried are
never stored, and its own stone and cobblestone are never used: only input fetched for the order is smelted and crafted. Bricks other
players put in the chest count toward the order (the order is about stock, not credit), so the bot makes nothing then.

**New demand.** The order stays open after it is met. An idle-only check (priority `FURNACE_IDLE`) reads the output chest again at most
every 20 minutes and makes only the gap when bricks were taken out. `bricks order N` with a larger N starts at once. Stops that new
demand or new supply can lift (`target`, `output-full`, `no-input`, `no-fuel`, `max-cycles`) keep the order open. Stops that need
Walter (`unreachable`, `fetch-refused`, `no-furnace`, `bag-full`, `stalled`, an error) close it.

**No hoarding.** Input is taken for the current gap only. Job stone and cobblestone left over at any stop that finishes the run go back
to the input chest. Fuel is fetched only for the batch it lights.

Rules kept: `S.goto` with digging off, the work zone for every position, reach and line of sight for every chest and the furnace,
private chests refused by `S.fetch`, nothing dropped (bricks that do not fit stay in the bag and the loop stops). `stop` and preemption
keep the state in `brain/state/bricks.json`. A restart while a run Walter started was going resumes it.

Once the charcoal job has started, brick orders leave its restart charcoal (default 2) in the bag even between runs. Supply a fuel chest for the shortfall. This reserve applies to brick orders, not to unrelated jobs.

Proven offline (`test/bricks.test.js`, fixture world): an order from cobblestone and fuel through smelting, crafting and storage, the
stop at the target, the gap made again after bricks are taken out, a raised order, input and fuel taken only for the gap, own bricks
and stone untouched, full output, no fuel, no furnace, refused input, stalls, cancellation and resume. Not yet proven on a server: real
furnace timing for cobblestone, the 2x2 inventory craft of stone bricks (the skills note that inventory crafts can time out on this
server; this module will not fall back to a table), chest reads and walking.

**Stops and leftovers.** A stop names what the order still owns: bricks made for it and not stored ("16 stone bricks made for the order
are in my bag; "bricks order" stores them first"), job stone or cobblestone in the bag, and a furnace load ("16 cobblestone of the order
went into the furnace at X Y Z and wait there; "bricks order" collects them"). The run state books a batch as in the furnace
(`run.furnace`) before `S.smelt` is called, so a stop while it cooks never counts the bot's own cobblestone as the job's. The next run
collects that load first (`io.collectFurnace`: reach and line of sight, stone, unsmelted cobblestone and leftover fuel), so it fetches only
what is still missing. Fuel fetched from the fuel chest for a batch is booked as job fuel (`run.fuel`); what was not burnt goes back to
the fuel chest when the run finishes, and the charcoal reserve stays in the bag.

## Real-physics evidence (`test/bricks-and-treefarm-physics.test.js`, offline, serial, virtual time)

The production module and its scheduler task, on the real mineflayer-pathfinder, prismarine-physics and the real Navigator at its
production default (`escalate: true`, so any walk without `escalate: false` would dig, bridge or pillar). The real body skills are used:
S.goto, S.fetch, S.store, S.smelt, S.craft, S.canSee. The world has two bays split by a wall with one doorway, a pillar, a 1-wide corridor
and a room for the output chest. Walter's own furnace with his iron is next to the job furnace. The lab models these:
- Chests and furnaces refuse to open, and hang, beyond 4.5 blocks from the eye to the block centre or without a clear ray (`brain/los.js` rules).
- Furnaces use vanilla timing: 200 ticks an item, coal and charcoal burn 1600.
- The 2x2 craft goes through prismarine-recipe.
- Every dig, place and walk option is recorded.
- Every tick moves under 0.35 blocks, apart from pathfinder recentring.

| scenario | result |
|---|---|
| bricks 1: a 24-brick order from cobblestone, through the doorway, past the pillar and along the corridor | 24 stored, 5295 ticks, 101 blocks walked, 19 opens in reach and view, 2 crafts, 0 digs, 0 places; coal fetched only for the batches (3 burnt). The bot's own stone, cobblestone, bricks and charcoal reserve are untouched, and Walter's furnace is untouched |
| bricks 2: the job furnace walled off by a player | `no-furnace`, nothing dug; the cobblestone and the coal fetched for the batch both go back (254 ticks). Mutation check: without `escalate: false` the walk digs through the wall |
| bricks 3: the corridor shuts while the bot carries 16 new bricks | `unreachable`, nothing dug; the stop says the 16 bricks are in the bag. Reopened, they are stored first and the order completes (5337 ticks) |
| bricks 4: `bricks stop` while 16 job cobblestone cook | the stop is clean and names the furnace load. The reopened order collects it, fetches only 8 more (24 in all, nothing handed back) and leaves the furnace empty. The bot's own 7 cobblestone are never smelted |

**Bugs the real-physics lab found** (each fix reverted alone fails its scenario):
1. Coal fetched for a batch that never lit (furnace walled off) stayed in the bag. It now goes back to the fuel chest (bricks 2).
2. A stop with crafted bricks in the bag (corridor shut) did not say so; Walter could not tell the 16 bricks were his order's (bricks 3, 4).
3. A stop while the job cobblestone cooked left `held.cobblestone` at the batch size. `held()` caps at the bag, which then held only the
   bot's own 7 cobblestone, so those were counted as the order's, smelted or handed to Walter's input chest, and a stale count stayed
   behind. The batch is now booked in the furnace before `S.smelt` (bricks 4).
4. The run after such a stop ignored the furnace load and fetched the whole gap again (32 drawn, 8 handed back). `S.smelt` merging the
   two loads in the furnace hid it. The next run now collects the load first (bricks 4: input drawn for exactly 24).

**Not proven by the lab** (model limits): server furnace and crafting packets and their timing, inventory desync, a player who
takes from the job furnace in between (the collect credits at most the booked load and never more than the bag gained), mobs, hunger,
chunk loading. **Not proven on a live server**: none of the above has run against the real server yet.
