# brain/coord: coordinate settlement work by demand (CIV-24, #739)

Opt-in, per bot. Nothing runs until a target is in the shared plan and the bot itself is told `coord start`. Each bot opts in for itself, so
either bot can decline the plan.

```
coord add bricks [priority N]     copy this bot's brick order (bricks input/output/furnace/fuel, "bricks order N" target) into the shared plan
coord add charcoal [priority N]   copy the charcoal settings (logs, output, furnace, target)
coord add restock [priority N]    one target per warehouse restock request (warehouse chests, keep, requests)
coord add kits [priority N]       the expedition kit (kit chest, loadout) drawn from the warehouse chests above their reserves
coord add supply [priority N]     the villager trade order (order chest, item, count, price, budget, "earn carrot N") paid from the warehouse
coord drop ID|bricks|charcoal|restock|kits|supply|all    the owner's cancellation: nobody works it again until it is added again
coord start | coord status | coord stop
```

The positions and levels are set with the existing jobs' own commands; `coord add` copies them into the plan, so both bots run the same targets.
A bot whose own direct order of that job is open or running (`bricks order`, `charcoal start`, `warehouse start`, `kit start`,
`trade order start`) leaves those targets alone.

## Kits and trade orders (`jobs.js`)

- **kits**: one target per kit chest (`kits:kit@X,Y,Z`). Its level is the whole loadout (the sum of the line counts) and its stock is read
  line by line, each line counted only up to its own count, so 30 extra torches never stand in for missing bread. A batch is one
  `runKit` (brain/kits/kit.js) with its reservations under `coord:<target>:`, so a restart releases only this target's holds. A kit that
  was ready once and is short again is booked as a replacement. Failures pause the target for every bot through the plan's cool-down
  instead of blocking one bot's kit state. Settling hands every carried line back to the warehouse chest it came from and delivers nothing.
- **supply**: one target per order chest and item. A batch is one `runOrder` (brain/supply/order.js) through the villager market: it reads
  the order chest, earns emeralds from surplus warehouse crops above their reserve when the order allows it, and buys only the gap.
  Settling books a pending trade, delivers bought goods, banks earned emeralds and returns carried ones through a market with no offers,
  so a cancelled or revoked order never trades again.
- The warehouse book is shared with the warehouse, kit and trade order jobs; the warehouse's own protected reserves are applied when they
  are higher than the target's.

## The shared plan

`bot-shared/settlement-plan.json` (`BOT_COORD_PLAN` moves it). Every change is a read-modify-write under the board's exclusive lock
(`brain/board/store.js` `acquire`). A write renames a finished temp file over the plan; Windows refuses that rename for a moment when
another process has the file open (an unlocked read), so the rename and the read retry briefly on EPERM, EACCES or EBUSY. It holds:

- **targets**: `{ id, job, item, chest, level, priority, params, owner, cancelled, coolUntil }`. The level is a stock level in one chest. The plan
  records no stock.
- **claims**: one live claim per target. A claim is a 10-minute lease, renewed as the batch goes on. It is closed as done, released,
  cancelled or expired.
- **results**: per batch, the chest count read before and after it and the gain. `coord status` totals only positive observed gains.

## One run (`engine.js`)

1. Stop at once on danger (low health, a hostile near), releasing this bot's claims.
2. Rank the open targets: the highest priority first, always. Among equal priorities the nearest target chest comes first, measured from
   where the bot stands (`io.here()`, wired to `bot.entity.position` in `index.js`); without a position, or at equal distances, by target id
   (the order up to #777). After every target the bot walks to, the rest are ranked again from where it now stands. Skip a target in these
   cases: its job is unknown to this bot, this bot's own direct order of that job is running, the target is paused, any of its positions is
   outside the work zone (checked before walking), the other bot holds the claim, or it was read saturated earlier in this run (below).
3. Read the target chest (the real stock), stamped with the plan's sequence. A saturated target (stock at its level) is skipped, unless this
   bot still carries something for it.
4. Claim. The claim is refused if another claim on the target closed after the read. The bot then reads again instead of working on old
   numbers.
5. Run one bounded batch of the real job loop (`brain/bricks/cycle.js`, `brain/charcoal/cycle.js`, `brain/warehouse/restock.js`), at most
   `cycles` cycles. Every job step first checks the claim. A cancelled target or a lapsed lease stops the batch at the next step. The
   bot then settles what it carries: owed output into the target chest, unused input back to its source.
6. Read the target chest again and record the gain. A job that is blocked (no input, no fuel, unreachable, refused, full), or a batch that
   leaves the chest short with no gain, pauses the target for 15 minutes for every bot.
7. Rank again from the top. A saturated target hands the bot to the next one. A run stops after `maxBatches` batches (default 4).

### Saturated targets in one run

Up to #777 every pass walked back to every target above the next open one to read it again, so one run of N targets cost up to N^2 target
reads. Now a target read at its level during this run is skipped without a walk (`saturated N/L (read earlier this run)`), and so is one the
other bot read at its level right after a batch it finished during this run (`read by smeo this run`, from the plan's results). Such a read
is trusted only while all of these hold, otherwise the bot walks and reads the chest again:

- the bot carries nothing for the target, and the target is unchanged (level, priority, chest, params, when it was set);
- no claim on the target, and no claim on any target whose positions include its chest (a batch that may draw from it or store into it,
  by either bot; a target of a job this bot does not know counts as touching it), is active or closed since the read;
- the target's priority is not above that of this bot's last batch, unless the read came after that batch: a higher-priority target is read
  again after every lower-priority batch, because a human may have taken stock from it meanwhile, and priority always wins;
- the other bot's result comes from a claim closed after this run started, and the batch ended after the target was last set.

Known limit: a human who takes stock from an equal- or lower-priority target during a run is seen at the next run (the idle routine runs
every 2 minutes), not after the next batch as before.

An interruption (preemption by eating or danger, the scheduler's stop) releases the claim at once, so the other bot can take over. With
it go the warehouse reservations the bot made for that target and never took (`job.interrupted`: the kit's `coord:<target>:` holds, the
restock request's, the trade order's `trade:` holds); kept, they stood between the other bot and that stock until a restart or their
10-minute expiry, and on tight stock the other bot's batch came back short and paused the target for every bot (real-physics scenario 3b in
test/settlement.trading-and-contention-physics.test.js). What the bot carries stays booked as carried. The interrupted bot keeps its job state. At its next run it settles what it carried for the target: a saturated target gets the owed output and
the unused input back. A crashed bot's claim blocks the target until its lease runs out. Walter's stop (`coord stop`, or the scheduler's
stop) turns coordination off on that bot until `coord start`. A preemption does not.

The idle routine looks again every 2 minutes while coordination is on (idle only, below the furnace priority). It does not run during the
bot's free time, which has a higher priority.

## What is proven

- **Fixture assumptions** (not evidence): a chest slot holds 64; fetch and store move items between a chest and the bag; 4 stone craft into
  4 stone bricks; one log smelts into one charcoal and one charcoal smelts 8 logs; walking always arrives; the bag never fills. The inputs are
  supplied stocked chests.
- **Executable evidence**: `test/coord.test.js`, offline and serial, using two plan handles on one file and the real job loops.
  - Two bots split two targets and nothing is done twice. The joint output is read from the chests and equals the credited total.
  - Handoff after an interruption and after a lapsed lease: the interrupted bot later returns its stone.
  - Priorities switch at saturation and switch back on new demand. Each run is bounded.
  - Owner cancellation mid-batch: finished bricks are stored, stone is returned, and neither bot works the target again until it is re-added.
  - Zones are checked before walking; danger stops the run.
  - A bot with a stale read re-reads. A job that reports progress the chest does not show gets no credit and is paused.
  - The charcoal loop and the module commands are covered too.
  - Disabling the claim check, the stale-read rule, the step check, the release on interruption, the settling or the observed credit each fails at least one test.
  - Selection: priority before proximity, nearest first among equals, the old id order without a position; each rule of "Saturated
    targets in one run" (the run's own reads, the other bot's results, a batch touching the chest, a higher priority read again, no result
    from before the run) and the trade order's `interrupted` release (tight stock: the other bot stocks the order at once; taken emeralds
    stay carried and go back on resume) each fails a test when cut out.
- **Real-physics measurements**: `test/coord.selection-physics.test.js` runs the real loop on mineflayer-pathfinder and prismarine-physics
  (fair play checked: reach 4.5 with line of sight, nothing dug or placed), each time in a fresh copy of one world, before (the engine of
  #777: id order, a re-read every pass) and after:
  - one bot, four equal-priority bays along a 44-block hall (two stocked): 1271 -> 370 ticks, 325.7 -> 83.7 blocks walked, 14 -> 7 walks,
    24 -> 18 chest opens;
  - two bots, two wings joined by a 1-wide corridor, four equal-priority bays: 734 -> 111 ticks, 269.9 -> 27.2 blocks, 22 -> 8 walks,
    46 -> 32 opens, 15 -> 0 corridor crossings, 115 -> 0 ticks with both bots in the corridor. With proximity and only each bot's own reads
    (a control in the test), both bots finished their own wing and then crossed at the same moment to read the other's bays: 29 ticks
    head-on in the corridor. The other bot's results of the run remove those crossings;
  - a far priority 1 bay is read and worked before a near priority 0 bay;
  - a trade order stopped the moment it reserves the warehouse's only free emeralds releases them; the other bot buys from a toolsmith behind
    a counter and stocks the order with no pause; cut the release out and that batch finds no free emeralds and the order is paused.
- **Executable evidence across processes**: `test/coord-settlement.multiprocess.test.js` runs two real Node processes
  (`test/coord-settlement.worker.js`) over one plan file, one book file and one fixture world file, each behind its own lock: a
  compounding settlement (bricks, a bread restock, a trade order that starts from zero emeralds and sells carrots, and a kit that takes
  the pickaxe the order bought, lost and replaced), a crash mid-replacement (the other process waits for the lease, refuses its stale
  read, finishes the kit; the restarted one hands its cargo back) and an interruption (taken over at once). Each closes with a census of
  every item, no take below a reserve, the bots' own items untouched, no reservation open and the villager ledgers equal to the counters.
- **Remaining certification**: never run on a server. Needs a run with two real bot processes on the C1 fixture, judged by end probes of
  the chests. Then a bounded played run on observed, unsupplied stock.
- **Known limits**: a lapsed lease while a slow step is still running can let both bots work one batch at once. The jobs size each batch to
  the gap they read in the chest, so the overshoot is at most one batch. Ranking is by priority, then by the straight-line distance to the target chest (not the path length, the job's other chests or the gap
  size). The measurements are from one lab world each; players do not collide there, villagers do not wander, and none of it has run on a
  server. A trade order's budget is counted per bot: an
  order interrupted on one bot and finished by the other can spend up to the budget on each. A trade order run releases every `trade:` hold of
  that bot on start (brain/supply/order.js), so one bot should not run a coordinated and a direct trade order at the same time (the busy
  check prevents that while the direct order is active).
