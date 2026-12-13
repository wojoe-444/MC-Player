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
