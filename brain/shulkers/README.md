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
   throw a pearl at it, twice at most; the bot must land 500+ blocks from the centre (else `gateway-dead` or `wrong-gateway`).
3. **Return gateway**: the gateway beside the outer arrival must be in sight within 12 blocks, or the trip is `stranded` at once (no search).
4. **Search**: from the arrival, then rings of 8 points every 32 blocks out to 160 blocks; a city seen on an earlier trip from the same
   arrival comes first. It stops at the first shulker or shell in sight, after 10 minutes, or after 4 search points in a row with no walkable
   way (the islands need bridges, which the bot does not build).
5. **Collect**: every shell in sight is picked up before any limit is checked, so no drop is left lying because a limit was hit. Then it fights
   the nearest shulker in sight it has not given up on, in melee reach with a clear line of sight. It stops when the order's shells are in the
   bag, at 10 minutes, at health under 12, after 8 fights, after 3 shulkers out of reach or out of sight, or when it keeps floating
   (levitation). Shells are counted from the bag before and after each act, never from a total.
6. **Home**: a stop in the middle of the fights first picks up the drops in sight. Back through the return gateway to the main island,
   into the open exit portal, then walk to the chest.
7. **Deliver**: shells the bag no longer holds are booked as lost. Boxes are crafted only from the shells this trip earned (the bot's own
   shells and boxes stay in its bag), stored with any spare shell, and counted only from the chest read back; boxes the chest gained beyond
   what the bot put in are another hand's.

Statuses: `filled`, `delivered`, `short` (a shell, no box), `no-city`, `no-shulkers`, `craft-failed`, `store-failed`, `unconfirmed`,
`not-ready`, `not-configured`, `unreachable`, `portal-dead`, `no-access`, `no-gateway`, `gateway-dead`, `wrong-gateway`, and the two that block
until `shulker ok`: `stranded` and `dragon-seen`. Two trips in a row that deliver no box also block.

## Retrieval plan

The same gateway always leads to the same outer island, so a trip that reached the outer islands saves the outer arrival, its return
gateway, the city it saw, the shulkers still in sight there and the pearls a trip used. `shulker plan` reads it back. Two trips that crossed
both gateways and delivered boxes mark the route repeatable (job state, not a registry status).

## What is proven

- **Fixture assumptions** (not evidence): the owner's word is taken as true before entry; the owner declares the portal, gateway, stance,
  exit and chest, and any main-island bridge already exists; in the tests a portal or gateway takes the bot where the fixture says, a pearl
  thrown at a gateway in sight goes in, a shulker in reach dies and drops the shells the fixture gives it, crafting turns 2 shells and a
  chest into a box, walking arrives or fails where a test says.
- **Executable evidence**: `test/shulkers.test.js`, offline and serial. A full trip crosses four verified crossings, fights only shulkers,
  leaves no shell lying, crafts two boxes from earned shells only and counts them from the chest read back; a second trip follows the plan
  to the city and marks the route repeatable. Each gate, the dragon, a missing gateway, no walkable main island, a dead gateway, a missing
  return gateway, the search bounds, the fight bounds, a failed craft, a chest that does not gain, lost shells and a stop mid-fight followed
  by `shulker home` each have a test. Over the real line-of-sight skill in the mock world the io sees and hits only shulkers in sight,
  refuses the dragon and throws only at a gateway in view. The source has no dig, place or block-use call and one attack behind the shulker
  check. Breaking each of 16 rules fails a test.
- **Remaining certification**: never run on a server or in a real End. Needs a played run: the gateway throw (aim and gravity), the outer
  arrival, real shulker fights (bullets, levitation, fall damage, hiding and teleporting), the real drop rate, a real search over void gaps,
  crafting at a real table, and a box placed and opened to prove it usable.
