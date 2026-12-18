# brain/husbandry: animal pens and the glow lichen farm

ROADMAP Phase 2, item 9 (animal pens: cows, sheep, pigs, chickens; shear sheep instead of killing) and item 11 (glow lichen with shears and bone meal).
Written for winter food resilience (Serene Seasons): a fenced, lit pen that holds a breeding stock and a larger winter herd, plus a lichen wall that makes light.
Tested offline only (`test/husbandry*.test.js`, mock world). **Nothing here has been run against the live game yet**; see "Not verified live".

## What it does

| piece | file | what |
|---|---|---|
| pen blueprint | `blueprint.js` | pure. A 7x7 interior (config `pen.w/d`), a fence ring (31 fences), a fence gate in the middle of the south side, torches on the posts (7; corners and every 4th post, never over the gate, every interior cell within 7 steps of one). Ordered fences, gate, torches. |
| site survey | `survey.js` | `findPenSite`: flat (`maxDy` 0), natural, dry, loaded ground, at least 60% grass inside (sheep regrow wool by eating grass), clear of other pens, trees and player blocks. `findLichenWall`: a plain stone face 3 wide, 2 high, open air two deep in front, no water or lava within 2. |
| herd policy | `herd.js` | pure. `decide(census, ...)` returns what to breed (pairs), cull (adults only), shear. Targets per species (`herd.targets`), x1.5 in winter. Never culls below the breeding pair (`minStock` 2), never a baby; food low halves the keep level; an overfull pen is thinned from the species with the most spare adults. |
| engine | `engine.js` | `buildPen`, `lure`, `breed`, `shear`, `cull`, `tendPen`, `tendLichen` (seed, bone meal, shear), `runBuild/runTend/runLichen` (the scheduler entry points). |
| module | `index.js` | chat commands, two scheduler tasks (`husbandry`, `lichen`) and two idle routines that only visit pens and farms that already exist. |
| state | `state.js` | `brain/state/husbandry-state.json`: pens (with `built`, `lit`, last census, `breedBlocked`), lichen walls, stats, `winter`. |

## Chat

| say | does |
|---|---|
| `build an animal pen` / `build another animal pen` | picks a site (or resumes an unfinished pen), crafts what it can, builds fence, gate and torches. Says what is missing instead of placing half a pen. |
| `tend the pens`, `breed the animals`, `shear the sheep`, `cull the herd` | one visit: lure what is missing, shear, breed pairs, thin the surplus |
| `start a glow lichen farm`, `tend the lichen` | finds a stone wall (or uses the saved one), seeds, bone-meals, shears down to the seed |
| `pen status`, `how are the animals` | one line: pens, herd counts, lichen, season, totals |
| `it is winter` / `it is summer` | sets the season flag (the bot cannot read Serene Seasons itself); default is winter |
| `pen routine on` / `off`, `stop the pen work` | the two idle routines (on by default; they do nothing until a pen or a lichen wall exists) |

The think-first autopilot has one action, `pens {op: build|tend|lichen|status}`, that calls the same engine through `bot._husbandry`. The hunting skills leave animals
inside a built pen alone (`S.penned`), so the food routine cannot eat the breeding stock; the cull is the only thing that kills them.

## Rules it keeps

* Survival-legit: a clear ray (`api.canSee`) to every block placed or opened and every animal fed, sheared or hit; reach limits; nothing placed but the pen's own fence,
  gate and torches and glow lichen on the farm wall; somebody else's block on the ring is left alone (reported as blocked).
* No half pens: materials are checked first (`Missing` names what is short); the crafter (the autopilot's `S.craft` when loaded) is asked for the gap.
* The gate is never left open: the bot enters, closes it behind, works inside, and leaves the same way (the `finally` of `tendPen`). Danger (health under 12, a hostile within 10, night for outdoor work) stops it before the gate opens.
* Food is put away before leaving the pen so the animals stay; lure hops are 4 blocks with a wait, and it goes back for stragglers.
* Drops of a cull or a shearing are walked over (no item piles). The lava bucket rule is `safehand`'s.
* Breeding: both parents within seconds, 5 minute cooldown per animal (`fedAt`). If a species fails to produce a baby three runs in a row it is put on hold for 30 minutes (season, food or room); the policy then does not cull below the breeding pair either way.
* Tools: the best sword in the bag (stone is enough); shears for sheep and lichen; no new tool tier is made.

## Real-physics evidence (`test/husbandry-and-ironfarm-physics.test.js`, offline, serial, virtual time)

The production module and its scheduler task, on the real mineflayer-pathfinder, prismarine-physics and the real Navigator at its
production default (`escalate: true`, so any walk without `escalate: false` would dig, bridge or pillar). The bot starts in a roofed barn
with one doorway, walks past a pillar to a built birch pen (fence ring, gate, torches) with 2 cows and 9 sheep. Walter's chest of wheat and
carrots stands in the barn. The lab models these:
- Vanilla entity reach: 3 blocks from the eye to the animal's hitbox, plus the crosshair on the hitbox; out-of-reach uses are refused.
- Shearing drops 1 to 3 wool as an item with a 10-tick pickup delay. Pickup uses the player box +1 sideways.
- Feeding uses up food only on an adult that is not in love and not on cooldown. Love lasts 600 ticks, a baby follows 60 ticks later, and
  the parent cooldown is 6000 ticks.
- Sword damage, hurt time and loot.
- Fence gates: block use at 4.5 to the nearest point of the block, with a clear ray.
- Every dig, place and walk option is recorded.
- Every tick moves under 0.35 blocks (0.52 in the air), apart from pathfinder recentring.

| scenario | result |
|---|---|
| husbandry 1: "tend the pens" from the barn | `Pens tended: bred 1 cow; culled 1 sheep; sheared 9.` 465 ticks, 69.5 blocks walked, 15 plain walks, 13 animal uses all in reach and view, 0 digs, 0 places. Every drop picked up, the gate shut behind, the bot's own food, tools and blocks and Walter's chest untouched |
| husbandry 2: the pen walled off by a player | `Pens: could not open the pen gate`, 0 digs, 0 places, no animal touched (224 ticks). Mutation check: without `escalate: false` the walk digs through the wall (`cobblestone@11,65,21`, `@11,64,21`) |
| husbandry 3: "stop the pen work" just as the last sheep is sheared | The stop is clean (out by the gate, gate shut; 5 wool piles still in the pen). The next "tend the pens" has nothing to shear but enters, picks up all 6 wool and breeds 1 cow and 2 sheep. Nothing is left lying; 12 wool in the bag (474 ticks in all, 0 digs) |

**Bugs the real-physics lab found** (each fix reverted alone fails its scenario):
1. **Animals out of reach were skipped without a word.** The walk to an animal used the Navigator's block reach (4.2 to its cell), and the
   check after it measured feet to feet within 3.6, which is not a player's reach. So the bot stopped short and skipped the animal: 4 of 9
   sheep were sheared, no cow was fed, and the cull swung at nothing for 30 s. It now walks within 2 blocks of the animal's cell and acts
   only at 3 blocks from the eye to the hitbox, with the animal in view (husbandry 1: `Pens tended: sheared 4.` when reverted).
2. **The walks escalated.** `tryGoto` and `gotoNear` were called without `escalate: false`, so a pen walled in by a player got a hole dug
   through the wall. Every walk of this job is now plain (husbandry 2 and its mutation check).
3. **Drops from a stopped run stayed in the pen.** The next visit only entered when there was something to shear, breed or cull, so wool
   from a stopped shearing lay there for good (2 piles). The pen visit now also happens for drops lying inside, and every visit ends by
   picking them up; each drop is tried twice at most (husbandry 3).

**Not proven by the lab** (model limits): animals following the bot through the gate (no tempt AI in the lab; the lure is untested here,
and a stop after the gate is opened from outside for a lure may leave it open), animal wandering and pushing, entity metadata keys, server
packet timing, mobs, hunger and night. **Not proven on a live server**: none of the above has run against the real server yet.

## Not verified live (check these first)

1. Entity metadata keys in 1.21.6: baby = index 16, sheep wool byte = index 17 (bit `0x10` = sheared). Wrong keys make every animal an adult and every sheep woolly.
2. Whether Serene Seasons blocks breeding in winter. The code copes (see the hold above) but the targets and the winter factor are guesses.
3. Torches on fence posts and `placeBlock` against a fence top; fence gate open/close through `activateBlock`; animals following through a gate that the bot opens (the lure sim in the tests walks the animals along the bot's trail).
4. Lichen: bone meal via `activateBlock` on a lichen block, `bot.dig` with shears dropping lichen, and the spread rate. Item names `glow_lichen`, `bone_meal`, `shears`.
5. Chickens: the seeds the bot actually carries (wheat seeds first).

## Follow-ups not done here

* Using the harvested lichen as light in rooms (instead of torches) and storing the wool/leather/lichen in the themed chests.
* Moving the pen underground, and a `lead`-based lure for mobs that ignore food.
* A dashboard card for the herd counts.
