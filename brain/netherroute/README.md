# brain/netherroute: a protected Nether supply route (CIV-31, #741)

Opt-in. Nothing runs until Walter declares the route and says `supply start`. The bot only walks into portals that already exist; it never
lights, builds, digs, places or fights. The pathfinder is never used in the Nether.

```
supply portal home 0 64 0       the lit overworld portal (the cell the bot steps into)
supply landing home 2 64 0      a safe cell beside it, at most 3 blocks away
supply portal nether 100 70 100 the lit Nether portal it links to
supply landing nether 102 70 100
supply source 104 70 100        the Nether chest the cargo comes from: it must be in reach of the Nether landing
supply store 8 64 3             the overworld chest the cargo goes into
supply want quartz 96           the order (a new "want" for an item starts that item's count again); "supply drop ITEM" removes it
supply start                    run trips (64 of each item a trip, up to 3 trips a run) until the order is filled
supply home                     come back with what I carry, no fetching; it also runs while the route is blocked
supply stop                     cancel; an open trip stays open (the bot may be in the Nether with cargo)
supply ok                       Walter checked the route: lift a block
supply status | supply report   report: earned, not credited, lost, another hand's, and what is assumed
```

## One trip

1. **Out.** Walk to the overworld landing and read it: a solid floor, free feet and head, no lava, fire, magma or similar within 2 blocks,
   every cell loaded, no hostile mob within 8 blocks; health 14+ and food 10+; the portal lit. Step into the portal (a second try after stepping
   back out). The dimension must change to the Nether and the bot must stand within 4 blocks of the declared Nether portal. Read the Nether
   landing the same way and step onto it.
2. **Leaving at once.** An arrival anywhere else, or at an unsafe Nether landing, is left straight away through the same portal, after one step to
   a safe cell beside it (the game sends a player back only after the player stepped out of the portal). With no safe cell beside it, the bot
   stays in the portal and reports *stranded*.
3. **Load.** From the Nether landing only: read the source chest, take the trip's load, read it again.
4. **Back.** Step into the Nether portal; the dimension must change to the overworld within 4 blocks of the declared portal; read the overworld
   landing and step onto it.
5. **Store.** Units the bag no longer holds (above what the bot held of the item when the trip started) are lost. The rest goes into the store
   chest, which is read before and after.

Steps next to and into a portal, and every move in the Nether, are short straight steps through the Nether network's `SegmentWalker` (live checks
for lava, holes and walls). The lava-in-hand guard runs before every step. Chests use the iron farm's io: reach, line of sight, the work zone,
private chests refused.

## Accounting

A unit is **earned** only when every step of its way was seen: the source chest lost it while the bag gained it in the Nether, both crossings
of its trip were verified (dimension and declared endpoint), and the store chest gained it. Everything else is kept apart:

- **not credited**: units whose source read failed, units stored after a return crossing that was not verified (a wrong portal), units the store
  was not seen to gain. A partial store settles these first.
- **lost**: cargo the bag no longer holds (a death, an item eaten or dropped). It shrinks the claim, verified units first; a reconciler never
  grows it.
- **another hand's**: units the store gained beyond what the bot put in.
- **old**: what the store held before (recorded per trip, never credited).

The order is filled only by earned units. Two verified round trips that each earned cargo mark the route **repeatable** in the job's state. That is
not a registry status and not certification.

## Stops and recovery

- **Blocking** (until `supply ok`): an unsafe landing, a portal that is not lit or does not take the bot through in two tries, a wrong arrival portal,
  stranded, an unexpected dimension, and two trips in a row that earn nothing.
- **Not blocking** (counts as a trip that earned nothing): a hostile mob near the overworld landing, an unloaded landing, low health or food, an
  unreachable chest.
- **Open trips.** A stop while the bot is in the Nether or carries cargo keeps the trip open. `supply home` (or the next `supply start`) resumes from
  what the bot observes: in the Nether it re-reads the source chest to verify what it took, then comes back; next to the overworld portal after a
  pause it finishes the return check; at home it stores. A stop inside a fetch books the units already in the bag.

## What is proven

- **Fixture assumptions** (not evidence): the portals, landings, source chest and store chest are declared and the Nether stock is supplied by a person.
  In the tests a portal sends the bot to its linked cell at once; walking and the straight step are teleports (the module test replaces
  `SegmentWalker.walk`); every non-air mock block is a full cube; there is no fall damage, mob attack or hunger. The work zone check does not know
  the dimension: a Nether position is checked against the overworld zone.
- **Executable evidence**: `test/netherroute.test.js`, offline and serial, 14 tests. A 96 quartz order is filled in two verified round trips, with own
  quartz, old stock and unrequested cargo untouched. Each endpoint hazard is refused. A stray arrival portal and an unsafe Nether landing are left
  through the same portal, and a walled-in portal reports stranded. A dead portal blocks on either side, and the cargo waits for `supply home`. A cancel
  in the Nether and a pause by the overworld portal are recovered and credited. Lost cargo, another hand's units, a source chest that lost fewer units
  than the bag gained, an unread source chest and a wrong return portal are never credited. Two empty trips block. The chat module runs over the real
  `S.fetch` and `S.store` skills (contract-checked), through two trips, a cancel inside a fetch in the Nether and `supply home`. It loads through
  `brain/index.js` ahead of the legacy portal commands. Disabling the return-crossing credit rule, the one-way reconcile, the arrival check, the
  fetch booking on a stop, the vitals check, the start landing check or the source verification each fails a test.
- **Remaining certification**: never run on a server. Real portals (walking in, the dimension change, chunk loading, the portal cooldown), real
  `SegmentWalker` steps onto each landing, two played round trips with every chest read at both ends, a played stop and `supply home`, and a bounded
  run on Nether stock that was observed rather than supplied.
