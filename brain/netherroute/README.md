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

A stop ("supply stop", or the scheduler) while the bot waits inside a portal for the game to send it through first steps back out to the cell it
stood on: a stop is never a crossing, and a player left standing in a portal is sent through a few seconds later on its own.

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
- **Real-physics evidence** (`test/nether-and-endprep-physics.test.js`, offline, serial, virtual time): the chat module and its scheduler task on
  the real mineflayer-pathfinder, prismarine-physics, the real Navigator at its production default (`escalate: true`), the real body skills
  (S.goto, S.fetch, S.store, S.canSee) and the real nav SegmentWalker, in one block map with both dimensions as far-apart regions. A modelled
  server portal sends a player who stood 80 ticks in a portal cell to the linked cell, with a 10 tick cooldown after arrival. Chests refuse
  (and hang) beyond 4.5 blocks or without a clear ray; every dig, place and walk option is recorded; every tick moves under 0.35 blocks except
  one pathfinder recentring per walk and one portal transfer per entry. Proven there: two round trips fill a 96 quartz order (852 ticks,
  50.8 blocks walked, 4 transfers, own quartz and old stock untouched); lava beside the Nether landing and an open chasm into lava under it
  are refused on arrival and left through the same portal without standing on the landing, touching lava or falling; lava beside the
  overworld landing stops the route before the portal; a player's wall between the bot and the portal is not dug through (a mutant without
  `escalate: false` in io.js digs it); a store chest walled off while the bot carries cargo keeps the trip open with the cargo in the bag, and
  `supply home` stores and credits it once reopened; a stop in the Nether mid-fetch is recovered and credited by `supply home`; a stop
  inside the portal steps back out.
- **Bugs the real-physics lab found** (each fix reverted alone fails its scenario):
  1. The straight step into a portal used the stock SegmentWalker, which counts a `nether_portal` block as a hazard: it stopped one block
     short, so every crossing ended `portal-dead` and blocked the route. The module test had replaced the walk with a teleport. io.js now
     uses a walker that lets exactly the aimed-at portal cell through (portal feet, open head, solid non-hazard floor); every other live check
     is the walker's own.
  2. `supply stop` while the bot stood in the portal waiting to be sent ended the task but left the bot in the portal; the game sent it
     into the Nether alone. It now steps back out first.
  3. A `supply home` that only stored cargo said "Supply delivered: ." (an empty reason).
- **Not proven by the lab** (model limits): chunk loading after a dimension change (all cells are loaded at once), the client's respawn and
  position packets, the real portal search and arrival cell, ghasts, piglins, hostile mobs, fall damage, hunger, lava flowing and fire
  spreading. The step out of a portal goes to the first safe cell (radius 1 checked), which can be the side of the hazard that caused the
  retreat (2.9 blocks from lava, at the edge of the chasm in the lab): safe by the radius-1 rule, not the safest side.
- **Remaining certification**: never run on a server. Real portals (walking in, the dimension change, chunk loading, the portal cooldown), real
  `SegmentWalker` steps onto each landing on a server (offline physics only so far), two played round trips with every chest read at both ends, a played stop and `supply home`, and a bounded
  run on Nether stock that was observed rather than supplied.
