# brain/ironfarm: renewable iron (CIV-20, #735)

Opt-in. Nothing runs and nothing is placed until Walter names the positions and says `iron farm start`.

```
iron farm floor 10 60 10       north-west corner of the 2x2 golem floor (the campfire layer)
iron farm pod 10 66 4          where the villagers are
iron farm materials 6 58 13    the stocked chest of chests, hoppers and campfires (naming it is permission to take them)
iron farm output 7 58 13       where the iron goes
iron farm plan                 what would be placed; changes nothing
iron farm start | iron farm status | iron farm stop    (stop closes the job)
```

**Split of work.** An iron golem farm has a spawning half and a kill-and-collect half. The spawning half (three or more villagers with beds and
workstations, the spawn platform, the walled pit) is a **declared settlement prerequisite**: a person builds it, the bot checks it by looking
and never assumes it. Before building, a run needs at least 3 villagers seen (line of sight) within 16 of the pod, the golem's 2x2 space at
y+1 and y+2 open, and a solid ring round the floor at y and y+1. Any of these missing stops the run (`prerequisite`) with nothing taken.

**What the bot builds** under the pit, bottom up, from the materials chest only (never its own blocks): a double chest at y-2, four hoppers at
y-1 (two on the chest tops facing down, two on their south faces facing north into them), and a campfire on each hopper at y. Every cell is
read first: done cells are skipped, a cell holding anything else stops the build (`site-blocked`: the bot never digs or breaks), and each
block is read back after placing (a hopper facing the wrong way stops it: `wrong-facing`). Hoppers and campfires are placed while sneaking,
because the block they are placed against opens a window when clicked. Supplied blocks not placed go back to the materials chest.

**Operation.** After the floor is complete the collection chest is read once: that iron is the **baseline** and is never credited. Each run
then makes one collection (the idle routine runs again every 10 minutes while the job is open): it reads the floor again (`floor-broken`
stops it), takes the iron and poppies from the collection chest, stores them in the output chest and reads that chest back.

- **Credited iron** is iron taken beyond the baseline and seen arriving in the output chest. When only part of a batch fits, baseline iron
  counts as stored first. The bot's own iron is never stored, and nothing is mined (the job never digs).
- **A renewal** is a collection that credits new iron after the previous read left the collection chest empty. Two renewals mark renewable
  iron in the job's state (`unlocked`). That is an observation of this farm, not a registry status, and it certifies nothing.
- `report()` in `cycle.js` keeps three lists apart: fixture (materials taken and returned, baseline, assumptions), measured (placed,
  collections, collected, credited, stored, renewals) and what certification still needs.

Stops a person must fix close the job (`site-blocked`, `wrong-facing`, `place-failed`, `floor-broken`, `dry` after 6 empty collections,
`unreachable`, errors). Stops that the settlement can lift keep it open (`prerequisite`, `no-materials`, `output-full`, `waiting`).

**Known limit.** Iron that someone puts into the collection chest after commissioning reads the same as a golem's drop. Telling them apart
needs a server counter (golems killed) or a probe of the golems dying; until then the credited figure is an upper bound in a world where
people use that chest.

Proven offline only (`test/ironfarm.test.js`, mock world): the build from stocked materials with facings, prerequisites, refusals, the
baseline, partial storage, renewals and the unlock, dry and broken floors, stop and restart, the module's commands, and the live io's
sneak, zone and line-of-sight checks. Not proven on a server: villagers spawning golems over this floor, campfires killing them and the
drops falling through to the hoppers, sneak placement against containers, hopper facing from the clicked face, and the chest opening under
hoppers.

## Real-physics evidence (`test/husbandry-and-ironfarm-physics.test.js`, offline, serial, virtual time)

The production module and its scheduler task, on the real mineflayer-pathfinder, prismarine-physics and the real Navigator at its
production default (`escalate: true`). The real body skills are used: S.goto, S.fetch, S.store, S.placeAgainst, S.canSee. The bot starts
on a stone deck next to three villagers and the walled pit. It walks down stairs into a room under the pit, where Walter's materials chest
stands; the floor is built in the pit's cells. A pillar stands in the room, and a 1-wide corridor leads to the output bay. The lab models
these:
- Chests refuse to open, and hang, beyond 4.5 blocks from the eye to the nearest point of the block, or without the crosshair on the
  block's shape. The crosshair test is a ray to the middle of the shape, or to a point 0.8 out to the middle of each face, that first hits
  that block.
- Placements are refused:
  - with nothing in hand;
  - when clicking a container without sneaking;
  - beyond 4.5 blocks;
  - when the clicked face is turned away from the eye or hidden;
  - when the bot is in the way.
- Hoppers face away from the clicked face, or down when placed on a top face.
- Every dig, place and walk option is recorded.
- Every tick moves under 0.35 blocks (0.52 in the air, for sprint-jumps on the stairs), apart from pathfinder recentring.

| scenario | result |
|---|---|
| ironfarm 1: "iron farm start" from the deck | The floor is built and commissioned: 10 places (chests, hoppers facing into them, campfires placed from the west rim), 372 ticks. Two golem drops (5, then 4 iron with poppies) are collected through the corridor; output iron 19, 9 credited, 2 renewals, `unlocked`. 560 ticks in all, 86 blocks walked, 35 opens all in reach and view, 0 digs. The bot's own iron, hopper and chest are untouched |
| ironfarm 2: the output chest boxed in by a player | The build run has nothing to store and does not go near the output chest (`waiting`). The collection run ends `unreachable`, nothing dug, and the stop says `5 iron from the farm are in my bag; "iron farm start" stores them.` (430 ticks). Mutation check: without `escalate: false` the walk digs through the box (`cobblestone@21,65,5`, `@21,64,5`) |
| ironfarm 3: the corridor shuts while the bot carries 5 iron and a poppy | `unreachable`, nothing dug; the stop names the 5 iron and 1 poppy in the bag. Reopened, "iron farm start" stores exactly those: output 15 iron, 5 credited once, the bot's own 7 iron kept (489 ticks) |
| ironfarm 4: "iron farm stop" on the way to the output chest with 4 iron | The stop is clean and names the 4 iron; "iron farm start" stores them; credited 4, once (462 ticks) |
| ironfarm 5: a collection chest hidden from a spot 0.2 off a cell centre (the bot walks there and sneaks the last 0.2) | `not in reach or not in view`, no open tried. Mutation check: with `S.canSee` as the check the bot opens it through the blocks (the lab refuses: `open timeout`) |

**Bugs the real-physics lab found** (each fix reverted alone fails its scenario):
1. **Chests opened through blocks.** `brain/los.js` aims at points 0.45 from the cell centre and counts a ray that ends in empty air as a
   view. Next to a chest (14/16 high, inset 1/16) those points are air, so `S.canSee` passed for a collection chest hidden behind its
   neighbour and the hoppers. The bot opened it from there, and the job hung on `open timeout`. The io now checks the crosshair on the
   block's own shape (ironfarm 5).
2. **Campfires were placed from below.** The check was that the bot could see the block, not the face it clicks. So the campfires went
   onto the hopper tops from the room below them: the server would accept that click, but no player could make it. The clicked face must
   now face the eye and be in view, and the bot walks to a spot where that holds (ironfarm 1: `place-failed` when reverted).
3. **The walk to the floor could never end.** `io.goto` used `GoalLookAtBlock`, which can never be satisfied for an empty cell (the floor
   corner before the campfires go in). It ran as "no path" and stopped wherever the partial path ended. Every chest and floor walk now goes
   to stand spots where reach and view hold wherever in the cell the walk stops, and never into the 2-high pit (ironfarm 1:
   `collection chest: not in reach` when reverted).
4. **A run with nothing to store walked to the output chest.** If that chest was out of reach, the whole job closed as `unreachable`. No
   farm iron or poppies in the bag now means no walk (ironfarm 2).
5. **A closed job did not say the farm's iron was in the bag** (corridor shut, or "iron farm stop" mid-walk). It now names the iron and
   poppies booked in `held`, capped at what the bag holds, and says that "iron farm start" stores them (ironfarm 3 and 4).

**Not proven by the lab** (model limits):
- Golems spawning, campfires killing them, and the drops falling into the hoppers. The tests put the drops into the collection chests
  directly.
- Hopper transfer timing.
- Server packet timing and inventory desync.
- Villager AI.
- Mobs, hunger and chunk loading.

`brain/los.js` is still lenient for non-full blocks everywhere else that uses it. That is a follow-up outside this module.

**Not proven on a live server**: none of the above has run against the real server yet.
