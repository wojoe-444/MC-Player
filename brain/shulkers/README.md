# brain/shulkers: recover shulker boxes after the human's victory (CIV-33, #743)

Opt-in. Nothing runs until the owner says the dragon is dead and asks. **The human fights the dragon.** This job never does: its io refuses to
fight anything but a shulker, and a dragon seen anywhere in the End withdraws the owner's word, stops the trip where it stands and blocks the
job. Walks are plain (`escalate: false`): nothing is dug, placed or bridged. Portals are only stepped into, gateways only entered by a pearl
thrown at a gateway block in sight.

```
shulker chest 10 64 10        the home chest the boxes go into (read before and after)
shulker portal 800 30 -1400   a lit End portal cell in the stronghold
shulker gateway 96 75 0       the main-island gateway block
shulker throw 92 74 0         where to stand to throw a pearl into it (within 8 blocks)
shulker exit 0 62 0           an exit portal cell on the main island
shulker want 2                boxes in all (default 2)
shulker victory               the owner's word that the dragon is dead (good for a week; "shulker revoke" withdraws it)
shulker start                 one trip       shulker home   come back with what I carry and deliver it (an open trip)
shulker ok | shulker stop | shulker status | shulker plan
```

## Why the owner's word comes first

Nothing in the overworld shows that the dragon is dead, and in the End a living dragon leaves no way out (the exit portal is closed). So the
trip needs the owner's explicit confirmation before the bot steps in. Once there it checks by sight: a dragon in view withdraws the word; the
main-island gateway, which appears only after the dragon died, must be seen before a pearl is thrown; the exit portal must be open before the
bot steps into it.

## One trip (`trip.js`)

1. **Gate**: the owner's word (from the owner, not withdrawn, under a week old), the route declared, the overworld, health 16+, 10+ food,
   4+ ender pearls (two throws a trip and spares), a sword or an axe.
2. **Out**: walk to the stronghold portal and step in; the dimension must become the End. Walk plainly to the throwing stance; no walkable way
   is `no-access` (the main island needs an agreed bridge) and the bot goes home by the exit portal. See the gateway (else `no-gateway`) and
   throw a pearl at it, twice at most; the bot must land 500+ blocks from the centre (else `gateway-dead` or `wrong-gateway`). A pearl
   falls, so the aim follows its flight (vanilla speed, gravity and drag) through the known blocks and takes the flattest pitch that enters
   the gateway cell before it touches anything; with no clear arc from where it stands the bot steps (plainly, at most 3 blocks) to a cell
   with the gateway in view and a clear arc, or does not throw. It throws only from 10 health up (a landing hurts 5), waiting to heal first.
3. **Return gateway**: the gateway beside the outer arrival must be in sight within 12 blocks, or the trip is `stranded` at once (no search).
4. **Search**: from the arrival, then rings of 8 points every 32 blocks out to 160 blocks; a city seen on an earlier trip from the same
   arrival comes first. It stops at the first shulker or shell in sight, after 10 minutes, or after 4 search points in a row with no walkable
   way (the islands need bridges, which the bot does not build).
5. **Collect**: every shell in sight is picked up before any limit is checked, so no drop is left lying because a limit was hit. Then it fights
   the nearest shulker in sight it has not given up on, in melee reach with a clear line of sight. It stops when the order's shells are in the
   bag, at 10 minutes, at health under 12, after 8 fights, after 3 shulkers out of reach or out of sight, or when it keeps floating
   (levitation: it waits until the effect is over and its feet are down, up to 20 s a time, six times at most). Shells are counted from the
   bag before and after each act, never from a total.
6. **Home**: a stop in the middle of the fights first picks up the drops in sight, and books any shell the bag holds beyond the bot's own
   and the trip's count (one that came in while the stopped act still waited). Back through the return gateway to the main island, into the
   open exit portal, then walk to the chest. A chest out of reach with earned shells in the bag keeps the trip open (`unreachable`, phase
   `home`): `shulker home` delivers them once the way is open.
7. **Deliver**: shells the bag no longer holds are booked as lost. Boxes are crafted only from the shells this trip earned (the bot's own
   shells and boxes stay in its bag), only at a crafting table that already stands within 16 blocks of the chest, reached by a plain walk,
   and only from what the bag holds (no table put down, no chest or table crafted). Then back to the chest; the boxes are stored with any
   spare shell and counted only from the chest read back; boxes the chest gained beyond what the bot put in are another hand's.

Statuses: `filled`, `delivered`, `short` (a shell, no box), `no-city`, `no-shulkers`, `craft-failed`, `store-failed`, `unconfirmed`,
`not-ready`, `not-configured`, `unreachable`, `portal-dead`, `no-access`, `no-gateway`, `gateway-dead`, `wrong-gateway`, and the two that block
until `shulker ok`: `stranded` and `dragon-seen`. Two trips in a row that deliver no box also block.

## Retrieval plan

The same gateway always leads to the same outer island, so a trip that reached the outer islands saves the outer arrival, its return
gateway, the city it saw, the shulkers still in sight there and the pearls a trip used. `shulker plan` reads it back. Two trips that crossed
both gateways and delivered boxes mark the route repeatable (job state, not a registry status).

## What is proven

- **Fixture assumptions** (not evidence): the owner's word is taken as true before entry; the owner declares the portal, gateway, stance,
  exit and chest, and any main-island bridge already exists.
- **Mock evidence**: `test/shulkers.test.js`, offline and serial: the trip logic over a fixture io. A full trip crosses four verified
  crossings, fights only shulkers, crafts boxes from earned shells only and counts them from the chest read back; a second trip follows the
  plan. Each gate, the dragon, a missing gateway, no walkable main island, a dead gateway, a missing return gateway, the search and fight
  bounds, a failed craft, a chest that does not gain, lost shells and a stop mid-fight followed by `shulker home` each have a test. The
  source has no dig, place or block-use call and one attack behind the shulker check. Breaking each of 16 rules fails a test.
- **Real-physics evidence** (Wave 8E): `test/shulkers.physics.test.js` drives the production module (its chat commands, its scheduler
  task, `makeShulkerIo`, `runTrip`) over real mineflayer-pathfinder, prismarine-physics, the real Navigator at its production default
  `escalate: true` and the real body skills, in virtual time. The lab enforces vanilla rules: portals move a player whose box touches the
  portal shape; pearls fly with vanilla speed, gravity and drag, a gateway sends the thrower to vanilla's exit position, a landing hurts 5;
  shulkers are 1x1x1 with 30 health; an attack lands only within 3.0 of the eye (to the hitbox) with a clear crosshair ray; drops are item
  entities that fall, with vanilla's pickup delay and pickup box; a chest or table is used only within 4.5 and in view; levitation,
  fall damage and regeneration act on the body; every dig or place is recorded. Every run checks: nothing dug, placed or refused, every walk
  `escalate: false`, every physics step under 0.35 on the ground (0.52 airborne), every other large move a portal or pearl transfer.

  | scenario | what it shows | ticks |
  |---|---|---|
  | S1 | home -> stronghold portal -> main island -> pearl -> end city (a shulker on a 2-high pillar) -> pearl back -> exit portal -> a box crafted at the home table from earned shells, verified in the chest; the bot's own shell, box and gear untouched; a second trip by the saved plan (walks straight to the city) marks the route repeatable | 1564 (trip 1), 3116 (both) |
  | S1b | a shulker hanging under a bridge 4 over the floor is fought from the floor (hitbox 1.38 away) | |
  | S2a, S2b, S2c | a wall before the portal (`unreachable`), a filled stair to the stance (`no-access`, home by the exit portal), the chest walled off on return (trip kept open, then `shulker home` delivers): nothing dug or placed; with `escalate: false` removed the same walks dig (2 and 7 blocks) and build (3) through | 8585, 934, 1540 + 46 |
  | S3a, S3b | a dragon at arrival: `dragon-seen`, word withdrawn, blocked, nothing attacked, no pearl; a gateway behind a wall: `no-gateway`, no pearl, home | 481, 1015 |
  | S3c, S3d | a bullet's levitation (4 damage, 10 s) after the first kill: no swing while floating, landed, the pillar shell picked up, home; health 7 after the first kill: the fight ends, the shell is picked up, the bot heals to 10 before the pearl back (lowest 5) | 1651, 1506 |
  | S4, S4b | `shulker stop` on the second kill (a fresh drop lying) and on the very tick a shell enters the bag: the trip stays open; `shulker home` picks up the drop, books the unbooked shell, crosses back and stores every dropped shell | 1553 |

  **Bugs the lab found and fixed** (each fix reverted alone makes its scenario fail, then restored):

  | # | bug | fix | caught by |
  |---|---|---|---|
  | 1 | the step into the stronghold portal stopped on the frame: the nav walker saw the portal room's lava under the portal ("hazard ahead"); every trip ended `portal-dead` | `EndPortalStepWalker`: a cell whose feet (or the open cells above it) are end_portal passes, only on the step into a portal | S1 |
  | 2 | the pearl, aimed straight at the gateway from the stance, fell 0.6 blocks, hit the bedrock under it and left the bot on the gateway's shell, 8 over the island | ballistic aim (`pearlFlight`, `pearlAim`) | S1 |
  | 3 | the walk back to the outer arrival ended one cell off it, where the return gateway's bedrock shell hides it: stranded in the End with the shells | `throwingSpot`: a plain step (3 blocks at most) to a cell with the gateway in view and a clear arc | S1 |
  | 4 | two shells dropped together are both picked up by the walk to the first; the second's pickup said false and the trip booked a shell "left lying" that was in the bag | `pickup` answers whether the drop still lies there | S1 trip 2 |
  | 5 | `S.craft` put the bag's crafting table down beside the chest (and dug it back) although the home table stood 7 blocks away; it may also craft a table or a chest | craft only at a standing table within 16 blocks, plain walk, `onHandOnly` | S1 |
  | 6 | the chest out of reach on return closed the trip with the earned shells in the bag; the next trip counted them as the bot's own | the trip stays open (`unreachable`, phase `home`) | S2c |
  | 7 | after crafting at the table (out of the chest's reach) the bot stored and read the chest from there: `store-failed`, boxes left in the bag | back to the chest after crafting | S2c |
  | 8 | six 1.5 s settles (9 s) ended the fights "I kept floating" during a 10 s levitation, the walk home began in the air and the pillar shell was left lying | settle waits until the effect is over and the feet are down (bounded) | S3c |
  | 9 | home from a fight that ended on 7 health the pearl back left 2-4 health; at 5 or less a landing kills | heal (wait, eat) to 10 before any throw; no throw at 6 or less | S3d |
  | 10 | a stop while a pickup still waited left the shell in the bag unbooked: `shulker home` said "I brought no shell home" and the shell became the bot's own | `goHome` books the bag's shells beyond the bot's own and the trip's count (in the End only) | S4b |

  Suspicions the lab did **not** confirm (code reverted to main): the fight measuring reach to the shulker's centre, and the walk onto the
  shell's own cell for a pickup. The Navigator's `GoalNear` ends close enough, so main's code kills a shulker on a 2-high pillar or
  under a 4-high ceiling and picks up its shell.
- **Remaining limits** (the lab does not model them; a played run must show them): chunk loading after a dimension change; shulker AI
  (aim, bullets as entities, peeking and the closed-shell armour, teleporting away when hurt); the 1.21 pearl that keeps flying through a
  gateway (here the thrower lands at the exit position); pearl spread; entity collision; endermen; hunger; window latency. Vanilla's exit
  position can differ between trips if blocks near the linked gateway change, so the plan's "same arrival" test is exact (a near arrival
  is treated as new). The design keeps `fightHealth` 12 while one pearl costs 5 and one bullet 4: a trip home after a bullet now waits to
  heal before the pearl back. A wall between home and the portal costs a long search first: the overworld long walk (`brain/nav/route.js`)
  wandered 2.4 km in S2a before `unreachable` (nothing dug; outside this module). Never run on a server or in a real End; a box placed
  and opened would prove it usable.
