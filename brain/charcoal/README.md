# brain/charcoal: charcoal processing (CIV-12, #732)

Opt-in. Nothing runs until Walter sets three positions and says start.

```
charcoal logs 10 64 -3      the stocked log chest (naming it here is permission to take its logs)
charcoal output 12 64 -3    where the charcoal goes
charcoal furnace 11 64 -3   an existing furnace; the bot never places one
charcoal start 32           run until the output chest holds 32 charcoal (default 16)
charcoal status | charcoal stop
```

Each cycle: read the output chest (stop at the target or when it is full), check the fuel, take up to 8 logs, smelt them at the
furnace, store the cycle's net charcoal (made minus burnt) and keep 2 charcoal in the bag as restart fuel. The last batch is sized
to land on the target. Starter fuel above the reserve stays in the bag. It is not counted as output.

Stops: `target`, `output-full` (what does not fit stays in the bag), `no-fuel`, `no-logs`, `no-furnace`, `fetch-refused` (private
chest, or not allowed), `unreachable`, `bag-full`, `stalled` (two batches in a row made nothing), `max-cycles` (32 a run).
Logs taken for a batch that is no longer needed go back to the log chest. The bot's own logs are never smelted.

Built on `S.goto` (no digging, work zone kept), `S.fetch` (private chests refused), `S.smelt` and `S.store`; their skill contracts
check each step against the bag and the chest. `stop` and preemption keep the state in `brain/state/charcoal.json`.
`charcoal start` resumes from it.

Proven offline (`test/charcoal.test.js`, fixture world): two cycles store net charcoal, the restart fuel is kept and the run stops at
the target.

## Real-physics evidence (`test/foodplot-and-charcoal-physics.test.js`, C1 to C4)

These run on the ladder lab: real physics, the real pathfinder, the production Navigator with `escalate: true` and the real body skills.
The log chest is in bay A, the furnace behind a doorway and a pillar, and the output chest in room C through a corridor. The furnace ticks
like vanilla (200 ticks an item, 1600 a coal or charcoal). Chests and the furnace refuse, and hang, when out of reach (4.5) or out of view.
`conserved()` checks that every oak log is in the log chest, the bag, the furnace or smelted, and that the charcoal adds up.

- **C1, happy path**: target 14 met, 3 restart charcoal kept, the bot's own logs (3 oak, 4 birch) and tools untouched, 0 digs and places,
  largest physics step 0.281, every open within reach and view.
- **C2, the furnace boxed in by a player**: `no-furnace`, nothing dug or placed, no furnace placed, the 8 fetched logs back in the log
  chest. Mutation control: without `escalate: false` the bot digs into the box.
- **C3, the doorway shut while carrying logs** (they go back), **then the corridor shut while carrying charcoal** (kept, counted as owed),
  both reopened: the target is met with nothing lost.
- **C4, `charcoal stop` in the middle of a smelt** (logs and fuel in the furnace, 600 ticks idle): the next start empties the furnace
  first, counts the batch, never smelts the bot's own logs and meets the target.

Bugs found and fixed (each fix was reverted to check that its test then fails):
1. **Borrowed logs stayed in the bag after most stops.** Only `target` and `max-cycles` returned them. After `no-furnace`,
   `unreachable` and the other stops, 8 of Walter's logs sat in the bag, where the bot's other work treats logs as its own (C2, C3: log
   chest 32 instead of 40). Every stop now returns held logs when the log chest is reachable.
2. **A stopped smelt left the logs in the furnace while the state still counted them as held.** The next start took the bot's own oak
   for them and smelted it. C4 on the old code: all 3 of the bot's own oak logs smelted, its own charcoal down from 3 to 2, and the state
   still claiming 5 held logs with none in the bag. The batch is now recorded in `st.smelting` before the smelt;
   a stop notes what left the bag, and the next start empties the furnace with `io.drainFurnace` (only charcoal, logs of the batch's
   kind and coal or charcoal fuel are taken) and counts the batch before anything else.

## Not proven

Not yet proven on a server: real furnace timing and furnace window updates, chest reads under lag, walking with other players about,
and `drainFurnace` against a real furnace window. If the furnace cannot be reached after a stop, the run stops `no-furnace` and keeps
`st.smelting` until it can (pending server certification).
