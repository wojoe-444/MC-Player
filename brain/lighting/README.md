# brain/lighting: torches in the dark spots the bot actually walks

Walter authorized (2026-10-26) block placing for **torches** (this module), plus a **work-site chest** and **shaft ladders** (brain/mining, through the same line-of-sight placer in `torches.js`; nothing else is ever placed), to light poorly lit places on the routes the bot uses. Rules this module keeps (tests in `test/lighting.test.js`,
`test/mining.torches.test.js`):

- **Line of sight**: a torch only goes on a block the bot can see (`api.canSee` / raycast) and reach (4.5), after `api.ensureLineOfSight` walked to a viewpoint; otherwise the spot is skipped and not retried for an hour.
  Without `bot.world.raycast` nothing is placed. The **top face** the torch is clicked on must be in view too (`torches.topInView`: the eye above
  that face, a clear ray to its centre or a point 0.4 in from an edge, 4.5 to its centre): from below a ledge the block's side is in view and its
  top is not, and nothing is clicked there (`top-not-in-view`). This rule holds for every user of `torches.js` (`place`, `placeChest`).
- **Walks**: to a standable cell from which that top face is in reach (4.3) and in view from the eye over its centre, nearest first, and
  only as a plain walk (`escalate: false`): the production navigator would otherwise dig, bridge or pillar to a dark spot, through a player's wall
  or a glass wall. Without such a cell it falls back to `gotoNear` (also plain).
- **Only plain floors**: solid full blocks with air above; never farmland, paths, water, lava, glass, slabs, stairs, leaves, containers, rails, doors ...; a plain neighbour within 2 is used instead.
- **Routes the bot uses**: a throttled `move` listener (every 2 s, on the ground, overworld) records the cells it stands on (`brain/state/lighting-state.json`, max 3000 cells, least used forgotten). Only route cells
  inside `config.areas` (Walter's base x -1100..-1020, y 100..200, z 2250..2360, +8) with block light below `placeBelow` (2) count as dark spots. Mining torches its own hallways (`brain/mining`).
- **Every placement is logged** (`TORCH at x,y,z ...` in brain.log, plus the last 300 in the state file). A torch covers route cells within 8 blocks for an hour; at most 6 torches per pass; one chat line per pass.
- **Torch supply**: with none in the bag it asks the crafting module (`craft 16 torch`, at most every 2 h); if that fails it says "no torches" at most every 6 h.
- **Idle routine** `lighting` (idle-only, on by default, 2 min interval, 10 min cooldown) and chat: `light up | place torches | fix the lighting` (risk high, runs now), `lighting status | how many torches have you placed`,
  `lighting routine on|off`.
- Never moves with lava selected (`safehand.ensureSafeForMove()` before each walk), stows the hand first, ctx checkpoints between spots, no timers (the listener is removed in `stop()`).

Periodic saves reserve their interval when the deferred snapshot starts. Samples during the write stay dirty for the next interval or shutdown. A forced save or a sample past the interval can queue one follow-up. Shutdown publishes the latest snapshot synchronously before reload.

The offline preload records up to 128 slow background saves per process in `offline-lighting.log` when any phase takes at least one second. The separate `clientLag.lighting` records include PID, estimated start and completion times, and phase durations. Snapshot and rename run synchronously. Async write latency includes waiting for the callback to run and cannot establish event-loop blockage. Capture is best effort and an abrupt exit can lose pending diagnostics.

Proven offline on real physics (`test/mobdrops-and-lighting-physics.test.js`: real mineflayer-pathfinder, prismarine-physics, the production
Navigator with `escalate: true`, brain/los.js, a placing model that refuses a face out of reach, out of view or turned away from the eye, and a
block-light flood fill from the torches that reaches the client 3 ticks late): a plain dark floor, a farmland cell ringed by water, a chest,
stairs and a slab (the torch on the nearest plain floor), a spot round a corner, a sealed alcove behind glass and a room walled off by a player
(skipped, no dig, each with a mutation check that the escalating walk digs), a ledge above the eye (torched from the step above it), a ledge that
cannot be climbed (nothing clicked from below), and a stop right after the first torch with a lava bucket in hand. Not proven on a server: real
light updates, sky light, light through slabs and stairs, real placement packets.

## For the integrator

Add `'lighting'` to `MODULES` in `brain/index.js` (after `'crafting'`). Nothing else; `torches.js` is also required by `brain/mining`. Light levels come from `bot.blockAt(p).light` (block light);
cells without light data are never judged dark.
