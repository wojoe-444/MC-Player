# brain/combat: tick-based combat reflex layer (ported from the arena benchmark)

`reflex.js` = `arena/combat_v3.js` with the best-on-both-benchmarks defaults baked in. `threat.js` = swappable threat assessment (line of sight, reachability; glass blocks arrows and mobs).

```js
const reflex = require('./brain/combat/reflex')
const combat = reflex.create(bot, { yieldIdle: true /* leave controls to navigation when nothing can hurt us */, idleSprint: false },
                             { routeDir: () => unitVectorToNextWaypointOrNull /* optional */ })
// each tick of your own loop: if (combat.engaged()) bot.pathfinder.stop() else resume the goal
combat.stop()  // clears controls and drops the shield
```

Defaults (see `DEFAULTS`): sprint-hit with 10-tick swings (no crit jumps), shield up vs skeletons with line of sight, kite from 5 mobs, encirclement escape from 6 mobs (swarm-only: it fights like plain fastswing until a real pack forms), wall-aware steering, glass blocks line of sight, `organize` on entry (armor, shield off-hand, sword in hand, bow/food in hotbar), eating and creeper rules as in the arena. `fireTrap` is OFF.

Rules for Walter's world: never digs/places, never chats, no slash commands. A movement key is never pressed with a lava bucket selected: `control()` puts the sword (or another harmless hotbar item) in the hand first and stands still if it cannot (Walter's rule 2; the safehand backstop stays the last line). Integrate at SAFETY priority; hand movement back to navigation with `yieldIdle` + `engaged()`.

Numbers and the full story: `arena/RESULTS.md`. Not tested live in the base world yet; benchmark runs are superflat arena and the obstacle course only, plus the offline physics lab below.

## Benchmark numbers for these defaults
Walled arena W7: 36.1s mean survival (fastswing 13.7s, 2.6x). Obstacle course difficulty 1: 63% mean progress, 2 of 6 finished. Alternatives: `openMin: 14` (kite/escape only with open space around) trades arena survival (22s) for course progress (83%, 3 of 6 finished); plain fastswing + wallAware + glassBlocksLos gets 13.7s / 89%.

## Offline physics lab (Wave 10E): `test/combat-reflex.physics.test.js`

The reflex (with `threat.js` and `brain/safety/bow.js`) runs on every tick on real prismarine-physics and real block shapes, against a small model of the vanilla 1.21 server: melee reach 3.0 with a line of sight (glass blocks it), attack strength and hurt immunity; zombie, skeleton and creeper AI with grid pathing; arrow ballistics (3.0 b/t, gravity 0.05, drag 0.99, 20-tick full draw, block collision); creeper swell (30 ticks) with vanilla exposure, damage and push; the shield; eating. The header of the test file lists the model and what it leaves out. Scenarios: C1 chamber (doorway, glass window with a skeleton behind it, lava bucket in hand, hand-off to the pathfinder), C1b zombie pressed to the glass, C2/C2s/C2L creeper by a lava pit (no shield, shield, lava bucket selected), C2b zombie across a lava channel, C3/C3b 6 and 4 zombies in a room with pillars and a lava pool, C4a-e archery (flat, ledge +6, ledge +9, pit -10, moving target, tunnel roof), C4e2 and C4g (no arc reaches the mob; glass), and `stop()` mid-fight and mid-draw.

On unmodified c2502c0, 16 of 18 scenarios failed. Each fix below is mutation-checked: put back alone, one scenario fails (mutants M1-M16 in the test file).
- `threat.js`: a mob with health metadata 0 (its corpse, 20 ticks) is no threat. It drew swings and arrows at corpses.
- `control()`: never a movement key with a lava bucket selected; a brake for any key that would walk into lava or off a drop of more than 3 blocks. `wallDist` counts lava and deep drops as walls, so flight, kite and escape headings avoid them. A shielded bot flees a fusing creeper when lava or a drop lies where the blast would throw it.
- `yieldIdle`: the keys are let go on the first quiet tick (a strafe key walked the bot 10 blocks with nobody steering).
- `doAttack`: no swing without a line of sight (a zombie within 2.2 blocks behind glass was swung at).
- Bow: a draw starts and an arrow is loosed only when the arrow's own arc reaches the hitbox (`bow.clearShot`, an exact voxel walk), trying the body, head and legs; `solvePitch` aims from -1.5 rad up to the highest-throwing pitch (it was clamped to -0.5..0.8, so pits and high ledges were missed); a dropped draw is cancelled by a slot switch, not released (release looses a weak arrow); a draw at a target that just died is dropped; `stop()` drops a draw.

Not fixed, and honest: the bot with no armor still dies to 5-6 zombies in a closed room (C3; it now never ends in the lava). The lab models the sword at 12.5 ticks to full strength; the reflex swings every 10 ticks (strength about 0.84). Nothing here is proven on a live server: armor, skeleton strafing, mobs pushing the player, block damage and latency are not modelled.
