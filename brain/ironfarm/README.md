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
