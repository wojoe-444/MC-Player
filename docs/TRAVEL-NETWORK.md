# Travel network: reusable routes, verified through camps (issue #449)

Roadmap #439, release R2 "Experience". Depends on #448 (the world memory) and #443 (verified outcomes). Code: `brain/nav/travel/`. Tests: `test/travel.*.test.js`
(fixtures only: a fake clock, polylines, a fake bot, and the repo's real pathfinder and physics over a voxel world; no server, no Minecraft, no network, no live state).
Design source: ROADMAP.md "Design: long-distance travel (camps as nodes)".

**What it is.** A per-world, per-player graph of the routes the bot has really walked: nodes (places, camps, docks, stair ends) and **directed segments** between them, each with how
long it took (game ticks and seconds, mean and worst), how reliable it has been, and what it needed (a boat, food). It records the trips that arrive, plans over the ones that were
verified, and gives one real decision in `brain/nav/reach.js` a conservative, opt-in way to walk a verified route round an obstacle it has met before instead of digging through it.
**What it is not.** A map (it never reads one; the world memory of #448 keeps what was seen), a pathfinder (the plain pathfinder still walks every step), or a builder (it digs and
places nothing; optional path building is only proposed, behind the build permissions).

## Files and isolation

```
<bot state>/memory/travel/<world-slug-hash>/<player-slug-hash>/travel-network.json     one network: a world and a player
```

The same three locks as the world memory (`docs/WORLD-MEMORY.md`): the **file name** is a function of both raw ids (slug + hash, so `../x` cannot leave the folder and two ids
that slug alike never share a file); the **header** repeats `world.id` and `player`, and a file whose header does not match is renamed `*.identity-mismatch-<t>` and the network
starts empty (never merged); a **handle** holds one world and one player. No identity (`BOT_WORLD_ID`, `api.worldId`, or `MC_WORLD_DIR` for the world; the profile name for the player)
means no network and no file. A file from a newer format is opened read-only; a torn file is set aside. Writes are atomic (tmp + rename) and bounded: 300 nodes, 600 segments, 120 obstacles,
6 plans, 50 incidents; the weakest segments (dead, blocked, unverified, least walked, oldest) go first and a well-walked verified one stays.

| File | What it is |
| --- | --- |
| `store.js` | the file, the three locks, atomic writes. No timers. |
| `model.js` | nodes, segments, journeys, statuses, invalidation, incidents, recurring obstacles, plan storage. Pure apart from `store.save()`. |
| `plan.js` | pure planning: `route`, `planReturn`, `itinerary`, `startPlan`, `resumePlan`, `advance`. Moves nothing. |
| `record.js` | learns from `nav.goto`: samples the bot's own position every 10 ticks, keeps the trips that arrived cleanly. |
| `follow.js` | walks a planned route with the plain pathfinder (`nav.gotoOnce`): vertices about 6 blocks apart, a leg that fails is invalidated at once. |
| `use.js` | the decision: prefer a verified route over a recurring obstacle (below). |
| `camp.js` | the arrival check of a camp (pure `verdict`, and `observe` of the footprint the bot stands in). |
| `desire.js` | optional improvements (fill a 1-block hole, cut a bump, dirt path): proposals and the permission gate. |
| `index.js` | wiring: identity, the three switches, the handle at `api.nav.travel`. |
| hooks | `Navigator.goto` (begin/end of a recorded journey), `Reach.goto` (the decision, before the first dig), `brain/nav/index.js` (attach, start, stop, status). |

## What is learned

A journey becomes **directed segments** `from A to B in a mode`. `A -> B` and `B -> A` are different segments. Modes: `walk`, `stairs`, `ladder`, `boat`. They are read from what
the bot stands on (a `*_stairs` block, a ladder cell) or sits in (`bot.vehicle` is a boat or raft); a stairs or ladder run counts as its own segment only when it climbs at least 3 blocks, a
boat run only when it covers at least 12 blocks; shorter runs are part of the walk. The two ends of a staircase are two nodes (a node absorbs a journey end within 8 blocks
horizontally and 2 vertically). Walking a stored line again (every vertex within 4 blocks) updates that segment, never adds a copy.

| Field | Meaning |
| --- | --- |
| `ticks`, `secs`, `maxTicks`, `secsMax` | mean game ticks and seconds over the clean walks, and the worst seen. The planner budgets the **worst case**: `max(mean x 1.25, mean + half the way to the worst walk)` |
| `ok`, `fail`, reliability | clean walks and failed attempts. `(ok + 1) / (ok + fail + 2)`: one clean walk 0.67, two 0.75, five 0.86, ten 0.92; a failure counts against it; a line not walked for 14 days is discounted 15% |
| `supplies` | `food`: the hunger the bot lost on the leg (shanks; the largest seen). `items`: `{ boat: 1 }` for a boat leg |
| `fast` | after 3 walks the fastest clean walk is the line `follow.js` walks ("smooth the stored line to the fastest track") |
| `night` | how many walks ended at night |

Status, from the ROADMAP ("scouted after one walk, verified after a walk back or a second clean walk, blocked after an incident. Returns use verified segments only"):

| Status | When | Planned over? |
| --- | --- | --- |
| `scouted` | walked once | no (`allowScouted` is opt-in for exploration) |
| `verified` | two clean walks in that direction, or one clean walk each way (a round trip verifies both directions) | yes |
| `blocked` | a follow failed, or a death within 6 blocks. Cool-down 10 minutes, doubled on each strike up to 2 hours; the same cell blocks every segment through it, both ways | no, until the cool-down passes; then ONE retest |
| `dead` | three strikes | never, until the bot walks that line to the end by itself (a recorded journey revives it as `scouted`) |

What is **not** learned (each counted in `digest.rejected` and tested): a jump of more than 12 blocks between samples (teleport, respawn), a journey shorter than 24 blocks, a journey that
dug or placed anything (the route would depend on edits), any journey with `res.via` set (dug, bridged, ladder work, or walked along the network already), a death, a
"follow the player" goal, another dimension (the Nether keeps its own logged network, `brain/nav/nether.js`), a journey nav did not report as arrived (the bot's real position
satisfies the goal: `Navigator.satisfied`, the same check as #443's `goto` contract).

## Planning (`api.nav.travel`)

| Call | Answers |
| --- | --- |
| `route(to, { from?, bag?, hazards? })` | the cheapest chain of **usable** segments from the node nearest the bot (within 24 blocks) to the node nearest `to`: legs, ticks, worst case, reliability, modes, what it needs and what the bag lacks. A route that needs a boat the bag lacks is planned again without boat legs (`alternative: 'without-boat'`), else refused (`missing supplies`) |
| `planReturn(home, { tod })` | "back before night": `home` if the worst case plus a 300 tick margin ends before tick 11,500; else the soonest **camp** that does (`kind: 'camp'`); else `stay` (already in a camp) or `hold` with the advice to dig in (`brain/safety/entomb.js`). A camp the arrival check marked lost is not a shelter |
| `itinerary(to, { tod })` | a trip of several days cut into walking days that each end at a camp (or the destination) before dusk; refuses ("no camp to sleep in at the end of the day") rather than hoping; rest days when the next leg does not fit |
| `startPlan`, `resumePlan(id)`, `advance(id, {ok, segId})` | the plan lives in the network file. After a restart, a sleep or a day change `resumePlan` returns `walk` (the next leg), `rest` (dusk: sleep at the camp; or missing food), `replanned` (a leg is blocked, expired or beside a fresh hazard, a camp was lost, or the bot is not where the plan left it), `abandon` (after 3 replans, or no route), or `done`. The old plan is closed when it is replaced, so it cannot be picked up twice |
| `noteCamp({ name, pos, bed, door, sig })`, `optionalPaths(segId)` | register a camp; list improvements with their permission verdicts |

`hazards` is the world memory's `hazardsNear` when #448 is running: a segment with lava, fire, magma, a death or a fresh mob within 4 blocks of a vertex is skipped **for that plan** (not
invalidated: the hazard ages out). Food is a static table (`plan.js FOOD`) and an estimate.

## The gameplay decision (opt-in, bounded, reversible)

`Reach.goto` tries the plain way first. When that fails with a retryable error (`no path`, `path search timed out`, `stuck`, `timeout`, `hazard`, `arrival check failed`) it used to
escalate straight to digging, bridging and towering. Now it first asks `nav.travel.prefer(...)` (`use.js`). Switch: `BOT_ROUTES=on|shadow|off`, or an empty file
`brain/state/routes-on` / `routes-shadow`, or `api.travelRoutes = 'on' | 'shadow' | false`. **Default off**, which reads nothing, counts nothing, writes nothing and leaves
`reach.js` as it was (tested, including that no file appears). Off always wins (`BOT_ROUTES=0|off`, a file `routes-off`). `shadow` works out and logs what it would do and changes nothing: the
way to collect evidence on the offline bed before turning it on. `bot._memory`-style rollback: delete `memory/travel/` to reset every network.

Conditions, all of which must hold, otherwise the old escalation runs unchanged:

1. mode `on`;
2. the obstacle is **recurring**: this place pair (quantised to 12 blocks) has failed the plain way at least twice, this failure being the second;
3. it is not cooling down: two verified-route attempts in a row failed in the last 30 minutes puts the pair on a 30 minute cool-down (no hammering);
4. a route over **verified** segments exists from here to there, with nothing blocked, dead, expired or beside a fresh hazard;
5. the bot carries what the route costs (a boat, and food for the legs) and can walk every leg: a boat leg needs a boat driver (`api.boat.cross(seg)`; none exists in the repo yet, so such a route is not taken);
6. it is not too late: now + the worst case + a 600 tick margin ends before tick 11,500. At dusk the bot keeps its old behaviour.

It then walks the route (`follow.js`), vertex by vertex, with the plain pathfinder only. **A leg that cannot be walked is invalidated at once** (blocked with a cool-down, every other
segment through that cell too, strike count up) and the route is planned again without it, at most twice; with no route left it hands back and `reach.js` digs from where the walk got to. The
same edge is never asked twice in one go-to, and an invalidated edge is not offered again until its cool-down ends. After the last leg it tries the real goal the plain way. An abort or a stop ends it at
once and is not an invalidation. A route walked this way is credited to its segments (more walks, verified sooner) and not filed again as a new trip.

## Decision evidence (offline only, opt-in, write-only)

A score difference cannot say whether the decision above ever ran, read the network, changed the choice or moved the bot. `evidence.js` records that, one JSON line per call to `prefer()`, from inside the
production decision. It is **on only when all of these hold**: `BOT_ROUTE_EVIDENCE=1`, an absolute `BOT_ROUTE_EVIDENCE_FILE` outside the bot's state folder (checkpoints and forks copy that folder), `BENCH_PORT`
set and `BOT_WORLD_ID` starting `campaign:` or `offline:`. Otherwise it is a frozen no-op and `use.js` runs exactly as before (a parity test compares choices, navigator calls, the network bytes and the counters).
It never changes the decision (a writer that throws is only counted), never reads a file (the bot never sees evaluator data, not even its own evidence), and does not touch `BOT_ROUTES`, movement, defaults or scoring.

Each episode carries a closed set of fields: `opportunity` and `mode`, `read` (the obstacle memory was consulted; `hits`), `considered` (a route was planned), `routeFound`, `altered` (mode on, route chosen
instead of digging) or `wouldAlter` (shadow), `dispatches` (the `nav.gotoOnce` calls made while walking it), `replans` and an `outcome` code (`mode-off`, `not-recurring`, `cooling`, `missing`, `no-route`, `late`,
`shadow`, `arrived`, `route-failed`, `last-step-failed`, `aborted`, `error`). No coordinates, labels, names, error text or segment ids: each chosen leg and the obstacle leave only as a salted content
fingerprint (mode, end-node cells, creation time; salt `BOT_ROUTE_EVIDENCE_SALT` or random, never written), with `atBaseline` against the network as this process loaded it. A header per process lists the
baseline fingerprints.

**Provenance is by content, never by id.** Segment ids are local counters: a reset arm that learns the detour in the run gets the same `s…` ids a retained arm loaded from disk, and a network rebuilt after a
quarantine reuses them inside one arm. The evaluator (`tools/offline/lib/route-evidence.js`, never loaded by the bot) re-derives provenance against the arm's baseline: preferably one the harness computes
from the arm's starting `travel-network.json` with the same salt (`baselineOf(data, salt)`), otherwise the file's first header. A restart mid-arm writes a second header whose baseline already holds what the arm
learned, so the per-episode `atBaseline` flag alone would over-credit; the tests show both that hazard and that a lost first header leaks credit unless the harness baseline is passed.

Credit (`assess(text, { baseline })`): no file is `unknown`, a header and no episode is `no-opportunity`; mode off (no read), read without a change (shadow, not recurring, cooling, no route, late, missing),
a change with zero dispatches, and a route whose every leg was learned in the arm all earn no retained credit. A record that skips a stage (dispatched without a chosen route, arrived without a dispatch,
a shadow that walked, mode off that read, an episode before its header, an unknown outcome) is invalid. `retainedArrived` needs `arrived` as well as use. A mixed route earns retained credit only when the pathfinder receives a waypoint from a retained leg. The final approach counts toward total dispatches only. The harness does not set these variables yet.

## Rules this keeps (CLAUDE.md, ROADMAP.md)

* **Fair play.** Reads only the bot's own position, food, bag, vehicle and clock, and, at a camp it stands in, the blocks of that footprint and the hostiles it can see (`los.canSee`). No block scan, no ray cast, no
  `findBlocks`, nothing through walls (a test scans the source). Nothing writes a position or velocity, presses a key, or digs, places or talks (scanned too).
* **Permissions (rule 3).** The network and the decision never dig or place. The only digging in a go-to is still `reach.js`'s. **Optional paths** (`desire.js`: fill a 1-block hole, cut a 1-block bump,
  dirt path after 4 walks with a shovel, at most 10% of the leg time) are only *proposed*, only on verified segments, and each needs an agreed job: `ctx.permits(kind, pos)` (integration point
  `api.travelPermits`; absent = no) and a spot outside the no-dig zone (`S.noDigAt`). No permission function means no proposal is allowed. Nothing in this change builds anything.
* **Autonomy and free time.** The decision is a different way to the same place: no chat, no step, no survival routine, no free-time slot is added, changed or scheduled over. The bot is not obliged to use the
  network; the switch is the human's, the choice at the obstacle is the code's own and logged ("is a recurring obstacle (2 times); walking 1 verified leg instead of digging").
* **Isolation.** Per world and per player (above). Ozo's routes are never Smeo's (sharing is #462's job).
* **Hands-off loop.** Off by default, shadow first, bounded retries and cool-downs, every refusal counted, a rollback that is a file or a variable.

## Evidence (what the tests prove)

`node scripts/run-tests.js travel nav. worldmem ladders reach` (needs the repo's `node_modules`: `NODE_PATH=<main checkout>/node_modules`). Fixtures only; no seeds, no acceptance run.

| Test file | Proves |
| --- | --- |
| `travel.model.test.js` (18) | a journey becomes a directed segment with time, reliability and food; re-walks update it; round trip and repeat verification; refusals (jump, short, edited, other dimension) counted; stairs and boat as their own segments with the boat as a supply; a failed leg invalidated at once, cool-down doubling, dead after three strikes, revived only by the bot's own walk; a block on a cell blocks both directions and nothing else, struck once; a death blocks what passes within 6 blocks; expiry; recurring obstacles and the 30 minute cool-down; caps; restart; two worlds / two players; copied, torn and newer files; id traversal and "unknown" |
| `travel.plan.test.js` (18) | verified routes only (scouted, blocked and dead are never planned over); snapping; hazards; **boat** (needed, alternative on foot, missing reported); food; **camp return before night** (home, nearest camp, hold, stay; lost camp is no shelter; worst case, not the mean); **multi-day** itinerary; a plan **resumed after a restart and a night** from the file (rest at dusk, next leg in the morning, done); replan on a blocked leg or a lost camp, abandon after three replans, replan when the bot is elsewhere, food on resume |
| `travel.record.test.js` (12) | a go-to is recorded from the bot's own samples (ticks, food, line, label); no scan or ray is ever used; **stairs** and **boat** told apart; failed, dug, via, teleport, death, follow-me and other-dimension trips are not kept; a death blocks the beside segments; switched off writes nothing and removes its listeners; camp arrival (ok, hostiles, missing door or bed, crater = lost); **optional paths need an agreed job**, never inside the property, never over something that must not be touched |
| `travel.use.test.js` (8, real pathfinder and physics) | **off by default**: digs as before, learns no obstacle, writes nothing; **shadow** logs and still digs; **on**: first meeting digs, the **second walks the verified route round a wall with zero digs and zero placements** and is credited to the segments, not refiled; **a blocked edge is invalidated at once, one strike, not walked towards again, the go-to still arrives by digging** (no loop); too late in the day, no food: old behaviour; **a stop ends it and invalidates nothing**; **stairs**: climbs a 5-high ridge and descends the far side with no digging |
| `travel.module.test.js` (13) | wired into `brain/nav`: an ordinary go-to is learned with the routes switch off, the file lands under `memory/travel/<world>/<player>/`; no identity = no network, no file; two worlds / players in one state folder; `stop()` removes its listeners; every switch (env, files, api, off wins, recording's own switch); a boat leg is followed with a driver, not tried without one (segment not blamed), invalidated when the crossing fails; the **source scan** (no dig, place, teleport, position write, key press, chat, timer, world scan, file read outside the store); the offline runner, mining, `skills.js` and `goals.js` are untouched |
| `travel.evidence.test.js` (20) | the **real** `prefer()` over a real network with a stub navigator: the offline-only switch (nine ways to be off, each writing nothing; a live world never records); parity of choices, navigator calls, network bytes and counters with evidence on and off; a throwing writer changes nothing; controls that earn no credit (no opportunity, no file, mode off, shadow, first meeting, altered but aborted before a dispatch); the positive case and a failure after dispatch; a route learned in the arm, the **same ids in both arms**, an id reused after a rebuild, the same route lost and re-learned, a restart mid-arm and a lost first header; forged stage-skipping records; no coordinates, labels, ids, salt or free text, fixed keys only. Mutating any credit rule, the read or dispatch hooks, the creation time in the fingerprint, or making the decision depend on evidence fails tests |

Existing suites that cover the hooks still pass: `nav.*`, `ladders`, `reach`, `worldmem.*` (`test/nav.reach.test.js` takes about 2.5 minutes).

## Limitations and gaps (honest)

* **Not proven in a live or isolated-bed run.** The evidence is fixtures. The plain planner's inability to find the way is **simulated** in `travel.use.test.js` (a search for a goal more than 25 blocks away "times out", the
  failure documented in `brain/nav/README.md`), because the real pathfinder finds every non-digging route that exists in loaded terrain. Where the real bot fails the plain way, and how often a verified route then exists, is unmeasured.
  First real check: `BOT_ROUTES=shadow` on the offline bed, then compare `nav.travel.status().decision` (`considered`, `notRecurring`, `noRoute`, `shadow`) with the dig counts of the same scenarios.
* **Graph density is unmeasured.** Nodes are journey ends merged within 8 blocks; a later journey that crosses an earlier line does not split it. Autopilot trips may be too scattered to join into routes. If that is
  so, the fix is junction detection (split a stored line where another walk crosses it), not a larger merge radius.
* Offline runs record the BOT_ROUTES and BOT_TRAVELNET environment overrides in the profile and cache key.
* **Decision evidence is fixture-proven only.** No offline harness sets `BOT_ROUTE_EVIDENCE` yet, the salt and the harness baseline still have to be passed by whoever wires it, and the evidence file is not in the run manifest. Fingerprints use node cells and creation time: two segments created between the same cells, in the same mode, in the same millisecond would share one (not observed; a journey makes one segment per node pair).
* **Nothing drives a multi-day trip or a return yet.** `planReturn`, `itinerary` and `resumePlan` are tested functions on `api.nav.travel`; no mission, expedition or step calls them (`goals.js`, `missions.js` and `skills.js` were off
  limits as concurrent work). The only wired decision is the dig-versus-route one in `reach.js`. Wiring "return before night" into the expedition code (#444 / #479) is the next step.
* **Camps:** the node, the arrival check (`camp.js`) and the shelter notion inside the network exist; the camp builder, the camp blueprint, the kit manager, the Xaero "Camps" set and the link to `brain/safety/shelter.js`
  do not. `noteCamp` is called by whoever builds one. The arrival check runs after a recorded go-to ends at a camp node, and a repair is only reported (`repair: ['door']`), never done.
* **No boat driver.** Boat segments are recorded, planned and costed, and followed only through an injected `api.boat.cross(seg)`; the repo has no boat controller (ROADMAP: prototype on the trial server first). Boat speed
  and the water-segment season note (Serene Seasons freezes water) are not modelled.
* **Desire paths:** proposals and the permission gate only. No builder consumes them, `api.travelPermits` has no producer, and "clear brush" is not derivable from a walked line.
* **Estimates are first guesses:** the reliability formula, the 14 day stale line, the 60 day expiry, the 1.25x worst-case factor, the 600 tick margin, the food table and "one hunger point per shank lost". Ticks are the recorder's own `physicsTick` count; a lagging server stretches
  them (the planner then over-estimates, the safe direction). A failure the bot caused (a bad dodge, a mob) blames the segment; the cool-down is what keeps that cheap.
* **A journey that needed digging teaches nothing**, by design: a tunnel the bot made is not yet a route. A journey with a boat but no `bot.vehicle` (an older mineflayer, a custom driver) is recorded as walking.
* **Per player.** Nothing is shared between Ozo and Smeo; the shared board is #462.
