# brain/coord: coordinate settlement work by demand (CIV-24, #739)

Opt-in, per bot. Nothing runs until a target is in the shared plan and the bot itself is told `coord start`. Each bot opts in for itself, so
either bot can decline the plan.

```
coord add bricks [priority N]     copy this bot's brick order (bricks input/output/furnace/fuel, "bricks order N" target) into the shared plan
coord add charcoal [priority N]   copy the charcoal settings (logs, output, furnace, target)
coord add restock [priority N]    one target per warehouse restock request (warehouse chests, keep, requests)
coord drop ID|bricks|charcoal|restock|all    the owner's cancellation: nobody works it again until it is added again
coord start | coord status | coord stop
```

The positions and levels are set with the existing jobs' own commands; `coord add` copies them into the plan, so both bots run the same targets.
A bot whose own direct order of that job is open or running (`bricks order`, `charcoal start`, `warehouse start`) leaves those targets alone.

## The shared plan

`bot-shared/settlement-plan.json` (`BOT_COORD_PLAN` moves it). Every change is a read-modify-write under the board's exclusive lock
(`brain/board/store.js` `acquire`). It holds:

- **targets**: `{ id, job, item, chest, level, priority, params, owner, cancelled, coolUntil }`. The level is a stock level in one chest. The plan
  records no stock.
- **claims**: one live claim per target. A claim is a 10-minute lease, renewed as the batch goes on. It is closed as done, released,
  cancelled or expired.
- **results**: per batch, the chest count read before and after it and the gain. `coord status` totals only positive observed gains.

## One run (`engine.js`)

1. Stop at once on danger (low health, a hostile near), releasing this bot's claims.
2. Rank the open targets by priority. Skip a target in these cases: its job is unknown to this bot, this bot's own direct order of that job is
   running, the target is paused, any of its positions is outside the work zone (checked before walking), or the other bot holds the claim.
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

An interruption (preemption by eating or danger, the scheduler's stop) releases the claim at once, so the other bot can take over. The
interrupted bot keeps its job state. At its next run it settles what it carried for the target: a saturated target gets the owed output and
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
- **Remaining certification**: never run on a server. Needs a run with two real bot processes on the C1 fixture, judged by end probes of
  the chests. Then a bounded played run on observed, unsupplied stock.
- **Known limits**: a lapsed lease while a slow step is still running can let both bots work one batch at once. The jobs size each batch to
  the gap they read in the chest, so the overshoot is at most one batch. Ranking is by priority only, not by gap size or travel distance.
