# brain/endprep: prepare a human End expedition (CIV-32, #742)

Opt-in. Nothing runs until Walter names the pickup chest and the portal and asks. **The human fights the dragon.** The bot finds the way,
checks it, and stages the kit; it never enters the portal, never puts an eye in a frame, and has no dragon combat ("kill the dragon" gets a
polite no). Every walk is plain walking (`escalate: false`): nothing is dug, placed or broken on the way, so a route that needs digging is
reported as needing an agreed way in, not dug through (rule 3).

```
end chest 14 64 -3     the pickup chest: the human collects the kit here, and the route starts here (the bot only ever adds to it)
end portal 812 31 -1460  any block of the portal room (a frame), from Walter or found after "end locate"
end kit                the agreed End kit; "end kit preset", "end kit add ITEM N", "end kit drop ITEM", "end spare eyes N"
end locate             find the stronghold by throwing eyes of ender from the bot's own bag
end route              walk pickup chest -> portal -> pickup chest and look at the frames
end stage              pack the End kit into the pickup chest from the shared warehouse
end prepare            end route, then end stage when the route is verified; reports whether the expedition is ready for pickup
end retry | end status | end stop
```

## Locate (`locate.js`)

One throw is one ray: where the eye left from and the way it flew (sampled from the `eye_of_ender` entity's moves). The first ray gets a stand
one baseline (160 blocks) to its side; two rays cross near the stronghold. Each further stand is halfway to the estimate and off its line, and
all rays are solved together (least squares). The reported uncertainty is the error a 1 degree bearing error would cause for the
best-crossing pair, plus the rays' spread. The search stops at 48 blocks of uncertainty, at 6 throws, when the bag has no eye, when a stand
cannot be reached (it tries the other side once), or at once when an eye flies less than 6 blocks: then it came down next to its target.
After each throw the bot walks to the dropped eye and picks it up (no item left on the ground); each throw records `picked`, `left` (out of
reach) or `shattered`.

## Route (`prepare.js` runRoute)

Before a long walk it wants health 14 and 8 food in the bag, and walks nowhere otherwise. Then: pickup chest -> portal (long legs through
`brain/nav/route.js` travel, the last stretch with `nav.goto`) -> look at the frames -> back to the pickup chest. The frames are read only when
the bot has a clear line of sight to them (`S.canSee`), from where it stands and up to 4 more stances next to frames it has not seen. A frame it did
not see counts as needing an eye. Outcomes: `verified` (both legs walked, at least one frame seen), `no-access` (stopped short; it says where
and how far, then walks home), `no-portal` (arrived, no frame in sight), `one-way` (could not walk back; says where it stopped). A verified
route is good for 24 hours.

## Kit (`prepare.js` stageKit, over `brain/kits/kit.js`)

The agreed End kit (32 bread, iron sword, shield, bow, 64 arrows, water bucket, iron pickaxe, 64 cobblestone, 16 torches, 8 ender pearls)
plus ender eyes: the eyes the portal still needs as the last verified route saw it (all 12 before a route check) plus 2 spares. It is packed by
the expedition kit loop (CIV-23): only from the warehouse chests named with `warehouse chest X Y Z`, above the protected reserve, never the
bot's own food, and never irreplaceable cargo. Its reservations in the shared book are named `end:ITEM`; the kit job (`kit:`), the
warehouse job and coordinated work never release them, and the End job releases only its own. The pickup chest read back is the only proof.
Two packings in a row that deliver nothing block it until `end retry`. When the human takes the kit and loses it, `end stage` again
fetches only the gap.

**Ready for pickup** means all of: the route was verified within 24 hours, the last packing read the chest back full, and that read holds
the kit sized to the current route (a route that now sees more empty frames makes an older kit short of eyes).

## What is proven

- **Fixture assumptions** (not evidence): an eye flies straight at its target for at most 12 blocks and the test adds up to 0.6 degrees of
  bearing noise; an eye that flies less than 6 blocks is within about 8 blocks of the target; the entity events of a throw are simulated, not
  from a server; walking either arrives or fails where the test says (a stand-in for nav places the bot; nav's own pathfinding is tested in
  `test/nav.*`); a chest slot holds 64; fetch and store move items between chest and bag; the warehouse is a stocked fixture.
- **Executable evidence**: `test/endprep.test.js`, offline and serial. Triangulation lands within its claimed uncertainty with and without
  bearing noise; near, no-eye, parallel, behind and blocked-stand cases stop honestly. The route is verified only after a round trip with
  frames seen; no access, no portal, one way, low health and low food each stop and say where. The kit is sized from the frames seen,
  staged above the reserve, read back, taken by the human and replaced with only the gap; a stale route or a kit short of eyes is not
  ready. Kit, warehouse and End reservations release only their own. Over the real fetch, store and line-of-sight skills in the mock
  world: `end prepare` walks to a real ring of frames, sees them, stages the kit and reports ready; a wall hides the frames behind it; a
  walled-off portal is no access and nothing is dug. The live throw io follows simulated eye entities and picks up the dropped eye. The
  code has no attack, dig, place, block-use or portal-use call. Breaking the line-of-sight check, the hold prefix, the unseen-frame rule,
  the route expiry, the return leg or the uncertainty each fails a test.
- **Real-physics evidence** (`test/nether-and-endprep-physics.test.js`, offline, serial, virtual time): `end prepare`, `end route`,
  `end stage` and `end stop` through the chat module and its scheduler task on the real mineflayer-pathfinder, prismarine-physics, the real
  Navigator at its production default (`escalate: true`), the real body skills and the real warehouse module and book, in a chamber of two
  warehouse bays (a doorway, a pillar), a 1-wide corridor, the pickup room, a second 1-wide corridor and a portal room with 12 frames over a
  lava pool. Chests refuse (and hang) beyond 4.5 blocks or without a clear ray; every frame read is re-checked with the lab's shape raycast;
  every dig, place and walk option is recorded. Proven there: the route is verified and the preset kit (with 10 eyes for 8 empty frames) is
  staged from both bays above the reserve, the bot's own bread and 3 eyes untouched, every `end:` hold delivered (517 ticks, 84 blocks
  walked, 7 walks), no lava touched, a frame buried behind a pillar never read; a walled-off portal room is `no-access` with nothing dug and
  the bot back at the pickup chest (a mutant without `escalate: false` tunnels into the room); a wall that goes up behind the bot is
  `one-way`, says where it stopped and stages nothing; a corridor closed while the bot carries kit items sends every item back to its own
  chest with no hold left open, and the kit is staged once it reopens; a warehouse short of pearls and eyes above its reserve gives an
  honest short kit, keeps the reserve and the bot's own eyes, and blocks after two packings that deliver nothing; a stop while carrying
  reports the cargo and the next `end stage` settles it.
- **Bug the real-physics lab found** (the fix reverted alone fails its scenario): `end stop` in the middle of packing said only "End prep
  stopped, N reservations released" while the bag held warehouse cargo the shared book still marks `carried`. It now names that cargo
  (read from the book) and says it goes into the kit or back at the next `end stage`. A stop during the very withdrawal (a few ticks) is
  not in the book yet and is not named; the book records it when the window closes and the next packing settles it.
- **Not proven by the lab** (model limits): eye throws (locate), walks over 96 blocks (nav/route travel), chunk loading, darkness,
  silverfish, mobs, fall damage and the stronghold's real corridors.
- **Remaining certification**: never run on a server. Needs a played run: eyes thrown in a real world with a real stronghold (the 1 degree
  bearing error and the 6 block "came down" threshold are unmeasured), a real long walk with chunk loading, mobs and night, frames read
  in a real portal room (silverfish, darkness and the stronghold's corridors are untested), a kit staged from observed, unsupplied stock,
  and a human who picks it up and fights the dragon.
