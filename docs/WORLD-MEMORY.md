# World memory: a persistent map of observed places and resources (issue #448)

Roadmap #439, release R2 "Experience". Code: `brain/memory/world/`. Tests: `test/worldmem.model.test.js`, `test/worldmem.observer.test.js` (deterministic fixtures: a fake clock,
a voxel room with a real ray caster, temp folders; no server, no Minecraft, no network, no live data).

**What it is.** One file per world and per player that says what that player has *actually observed* there: where resources are and how many were seen, what is in the
containers it opened, where it is dangerous, how long trips took, and whose things they are. It is queried instead of re-looked-up, and it is honest about how old and how sure each
belief is. **What it is not.** A map of the world (it never reads one), a planner, or a replacement for `brain/autopilot/memory.js` (which keeps its job: the no-dig zone and the
base). It adds the per-world, per-player layer under it and above the older record files.

## Files and isolation

```
<bot state>/memory/world/<world-slug>-<hash>/<player-slug>-<hash>.json      one map: a world and a player
<bot state>/memory/world/legacy-claim.json                                  which world imported the older record files
```

Three separate locks keep two worlds with identical coordinates (or two players) apart:

1. **The file name** is a function of both raw ids (slug + hash of the raw id, so `Café` and `Cafe` never share a file and `../../x` cannot leave the folder).
2. **The header** repeats `world.id` and `player`; a file whose header does not match is renamed `*.identity-mismatch-<t>` and the map starts empty. It is never merged.
3. **The handle** holds exactly one world and one player. An observation that names another (`world:` / `player:` fields) is refused (`wrong-world`, `wrong-player`).

Coordinates are also keyed by dimension (`overworld|x|y|z`, `the_nether|...`). A world id is never "unknown": with no identity the map does not start.

World identity, strongest first (`identity.js`): `api.worldId` or `BOT_WORLD_ID` (what an offline runner or campaign should set: the seed + level name it created the world from), the
`level.dat` of `MC_WORLD_DIR` / `api.worldDir` (`level:<seed>:<level name>`), and, weakest, the world spawn + game version the server told the bot (`spawn:x,z@version`). The spawn
identity is only for the live LAN world: two worlds can share a spawn. A player is the profile name, else the account name, lower-cased.

## What is stored

| table | key | fields |
| --- | --- | --- |
| `cells` (blocks worth remembering) | `dim|x|y|z` | `k` block, `r` family (`iron`, `wood`, `lava`...), `c` category, `s` source, `t0`/`t` first and last seen, `cf` confidence, `st` `p`resent or `d`epleted, `n` confirmations, `o` owner, `a` told access rule |
| `containers` | `dim|x|y|z` | `items` as last opened (null = seen but never opened), `slots`, `t`, `s`, `cf`, `o`, `out` (items seen leaving), `gone`, `a` |
| `hazards` | `dim|kind|cell` | deaths, mob sightings (`mob:creeper`, 3 minute life): `t`, `n`, `ttl`, `s`, `cf`, `note` |
| `places` | name | named places (`home`, waypoints, `site:<name>`), `kind`, `s`, `t`, `o` |
| `legs` | pair of ends | real walks: `n`, `ok`, mean/min/max seconds, `dist`, `t` |
| `trail` | 8-block cell | where it has been (so "I have not looked there" is answerable) |
| `corrections` | last 100 | every contradiction: what it was, what it became, by whom, and refusals (`rejected: true`) |
| `rejected` | counters | `unfair`, `invalid`, and the last one (evidence that the door works) |

Caps (store.js `CAPS`): 20000 cells, 500 containers, 500 hazards, 300 places, 400 legs, 4000 trail cells; the sweep drops depleted and lowest-confidence records first.
Ores, wood, water, lava and other hazard blocks, chests/barrels/shulkers, stations, beds and a few crops are remembered (`rules.js classify`); plain stone, dirt and the like are not.

## Sources, confidence, contradiction

| source | meaning | rank | base confidence |
| --- | --- | --- | --- |
| `opened` | the bot opened the container and read its slots | 4 | 0.97 |
| `mined` | the bot dug it, or saw the cell empty | 4 | 0.99 |
| `self` | the bot's own act or body: died here, checked the chest | 4 | 0.97 |
| `placed` | the bot put it there | 3 | 0.95 |
| `sight` | a ray from the eye reached it | 3 | 0.9 |
| `walked` | travel legs | 2 | 0.75 |
| `told` | Walter, a waypoint book | 2 | 0.6 |
| `legacy` | an older record file (no proof of anything) | 1 | 0.5 |
| `inferred` | a guess from other beliefs (never from the world) | 0 | 0.3 |

* Two first-hand looks (rank 3 or 4): the newer wins, because it is simply the state of the world now (a vein mined out, a block placed where one was).
* Otherwise the stronger source wins; a weaker or older claim is **refused and logged** (`rejected`), unless the belief it contradicts has aged below the stale line.
* An observation older than what is held (more than a second) never replaces it, whatever its source. A newer legacy chest record does replace an older open (another module really opened it).
* Repeated confirmation raises confidence; a contradiction replaces it with the new source's base confidence.

**Expiry.** Confidence halves every half-life of the injected clock: ore 14 days, wood 3 days, crops 6 hours, water 30 days, containers 3 days, hazards 7 days, a death 7 days,
a mob sighting 3 minutes, a walked leg 14 days. Below 0.35 a belief is `stale` (look again before relying); below 0.08 it `expire`s and the sweep deletes it (also
`recall({includeExpired:true})` still shows it before the sweep). Depleted records are kept 7 days so nobody walks back for them. **Quantities have their own clock**: an ore count older than
6 hours is reported as `olderThanTtl` and left out of the available total, a container's contents older than 20 minutes are `stale` and left out of `totals.available`.

## Queries (the handle: `bot._memory.world`)

| call | answers |
| --- | --- |
| `recall({ resource, from?, dim?, action?, max? })` | sites of iron / coal / wood / water / lava / chest ... (a family name or any block or item name of it): `verdict`, `counts`, `quantity` and per-site `status`, `cells`, `dist`, `travel`, `conf`, `ageMs`, `src`, `own`, `access` |
| `stock({ item, from?, dim? })` | where the item was when containers were last opened, how many, how old, whose |
| `hazardsNear(pos, radius)` | lava and other hazard blocks, deaths, live mob sightings within radius, nearest first |
| `travelCost(from, to)` | mean seconds of walked legs (either direction), range, success rate; else a labelled `straight-line-estimate` (`known: false`, confidence 0.2) |
| `place(name)`, `explored(dim, pos)`, `forBrief(pos)`, `digest()`, `corrections()` | named places, how much of the neighbourhood was walked, the few lines the dawn brief sees, counters, the contradiction log |

Statuses of a site (`recall`) or a stock (`stock`):

| status | meaning |
| --- | --- |
| `available` | last seen present, fresh enough, allowed |
| `stale` | seen present, but the belief has aged out |
| `unloaded` | seen present; the chunk is not loaded now, so it cannot be confirmed from here (a lead, not a fact) |
| `depleted` | seen gone (mined, taken, replaced) |
| `forbidden` | not ours to take: the property (no-dig zone), another owner, a reserved chest, "ask first" (`askable: true`), or a told rule |
| verdict `unseen` | no record at all: this player has never observed it in this world. It says nothing about what the world holds |

The verdict is the best status among the sites: available, then unloaded, stale, forbidden, depleted, else unseen.

**Access rights** (`rules.js`, Walter's rules): a container is `free` when it is the bot's own (`own: 'self'`) or when it is marked shared and the item is common crop food
(`bread`, `baked_potato`, `potato`, `carrot`, `wheat`, `beetroot`, `beetroot_soup`, `melon_slice`, `pumpkin_pie`, `sweet_berries`); anything else is `ask` (`forbidden`, `askable`). A reserved
chest (the reset-gear and junk chests of `storage-model.js`) and anything owned by another is `forbidden`. Digging or entering a cell inside the no-dig zone is `forbidden: property`.
`told({kind, pos, access, own, why})` records Walter's say-so and overrides these defaults, never what was seen. The no-dig zone and the reserved set come from
`brain/autopilot/memory.js` (`setPolicy`), so the map answers with the same property rules the bot digs by.

## The observation source (`observer.js`)

A real source, not a test hook. It needs only the bot and its world; it does not read the planner, the autopilot, goals or the brief, so it runs unchanged under a **planner-off profile**
(`planner.enabled: false`), a hand-driven bot and the autopilot. It starts with `brain/memory` (`startWorld()` in `brain/memory/index.js`, independent of `enabled()` for the dawn brief).
Every 2 s (and on demand: `bot._memory.look()`):

* a fan of 160 rays from the eye, rotated a golden angle each pass so successive passes cover the sphere; range 24; a ray records **only the first thing it hits** (solid or liquid). A vein is followed
  neighbour by neighbour (at most 24), each only if it is itself in line of sight (`los.blockVisibleFrom`). `bot.findBlocks` and chunk scans are never used to learn anything.
* known cells within range are looked at again when they are in view now: a clear view of a cell that held ore and now holds air is how a depletion is learned. Cells nobody can see are left alone; unloaded chunks are
  left alone (the only thing asked of the world about an unseen cell is "is this chunk loaded?").
* hostile mobs only with a clear line to them; containers from the window the bot itself opened (`windowOpen`/`windowClose`, read at close); its own digs, placements and deaths; trail cells; and travel legs
  (how long it really took to get somewhere: a leg closes after 6 s standing still, at 3 minutes, or never on a jump of more than 80 blocks).
* **A second lock at the door** (`model.observeBlock` etc.): a `sight` record needs an eye position within 32 blocks and, when the module attached it, a fresh line-of-sight check; `xray`, `scan`, `findBlocks`, `chunk`,
  `server`, `debug` and the like are refused as `unfair` and counted in `digest().rejected`; unknown sources, bad positions and news from the future are `invalid`.

Nothing in the observer moves the bot, digs, places or talks.

## Unifying the older records

| older record | now |
| --- | --- |
| `brain/autopilot/memory.js` (`setChest`, `forgetChest`, `addDeath`, `addPlace`) | written through to the map as `opened` / `self` observations; the autopilot's own tables are unchanged. `mem.world()` is the handle; found by folder, so with no map running nothing changes |
| `base-memory.json`, `chest-index.json`, `crafting-chests.json`, `stations.json`, `waypoints.json`, `site.json` | imported once per change as `legacy` / `told` beliefs with their original times (`legacy.js`), re-read when `mergeIndex()` re-reads them |
| `brain/memory` | hosts the observer, the handle (`bot._memory.world`) and adds `worldMap` (a few lines on iron, coal, wood, water, diamond) to the dawn brief's state |

These files name neither a world nor a dimension, so the import is **claimed**: the first world to import them owns them (`legacy-claim.json`); another world or player in the same bot folder skips them
(`claimed-by-another-world`). Everything imported lands in the overworld. A legacy record never creates proof: a chest listed without items is not "empty".

## Switches and rollback

`BOT_WORLDMEM=0`, an empty file `brain/state/worldmem-off`, or `api.worldMemory === false` leave the bot playing with no map (`bot._memory.world === null`). Deleting `memory/world/` resets every map.
Reverting the commit is safe: nothing else reads these files; `brain/autopilot/memory.js` falls back to its old behaviour when no handle is registered. A file written by a newer format is opened read-only.

## Evidence (what the tests prove)

`node --test test/worldmem.model.test.js test/worldmem.observer.test.js` (needs the repo's `node_modules` for `vec3`; the model file's logic needs none).

* quantities, nearest site, family names, `unseen` wording; travel cost from real legs and the labelled estimate; hazards by distance with mob sightings lapsing;
* `unloaded`, `depleted` (and its week of memory), `forbidden` (property, reserved, ask-first, shared crop food, a told rule) told apart; stale and expired by category, quantity TTLs;
* contradictions: source rank, newer first-hand look, stale yields, refusals logged, late news refused; emptied chests;
* isolation: two worlds with identical coordinates, two players, two dimensions, a copied file, slug collisions, path traversal, `unknown` ids, read-only newer format, torn file;
* fair observation: only the exposed vein, coal, lava and chest are recorded in a closed room; the vein continuing behind the wall and a buried diamond are not (and appear nowhere in the file);
  every recorded cell independently has a line of sight; `findBlocks` is never called; x-ray, scan and unseen "sight" are refused at the door and counted;
* a depletion behind a screen is not known; an unloaded chunk is "unloaded", not "gone"; mobs only with a line; windows, digs and deaths; travel legs;
* planner-off: the module starts the source with no `bot._ap`, no brief and `planner.enabled: false`; two worlds in one bot folder stay separate; every switch works.

## Limitations (honest)

* **Detection is probabilistic and slow for small far targets.** 160 rays per 2 s pass cover cave walls quickly, a lone ore block 20 blocks away may need many passes (the fan rotates). No lighting model: a dark tunnel
  is "seen" as if lit, so the observer can know an ore a real player would miss in the dark (a gap against rule 1 to close with `brain/lighting`/light levels before trusting it for pure-darkness caves).
* Single block of a double chest is recorded; the other half is a separate record. Contents are read when the window closes.
* The live LAN world is identified by spawn point only unless `BOT_WORLD_ID` / `MC_WORLD_DIR` is set; two live worlds with one spawn would share a map. The offline runner and campaigns do not set `BOT_WORLD_ID` yet (see integration notes).
* Legacy files carry no dimension; they land in the overworld. The "claim" rule means a second world never gets them (by design, but it also means they are not reused there).
* Travel cost is the direct leg between two places walked at least once (8-block tolerance), either way; there is no route graph or multi-leg planning (#449).
* Time is the injected clock (`api.now`), so an accelerated offline clock ages beliefs accelerated. Half-lives are first guesses, not tuned.
* Not wired into any decision: no step, skill or goal reads `recall()` yet. The autopilot's `think.js` could include `world.forBrief`/`recall` in its observation (not done: out of scope here).
* Not proven in a live or isolated-world run: the evidence is fixtures. The first real check is an isolated-bed run reading `digest()` and `corrections()` afterwards.

## Lessons for `docs/guides/hands-off-loop-guide.md` (to merge when the branch lands)

Transferable (any agent with a memory of an environment):
1. **Make unknown a first-class answer.** Separate `unseen` (never observed) from `unloaded` (known but not checkable now), `depleted` (observed gone) and `forbidden` (not allowed). A memory that returns only "found / not found" teaches the planner to walk to empty places and to treat "I never looked" as "there is none".
2. **A belief carries its source, its time and a half-life; a quantity carries a shorter clock than a location.** Ore stays where it was; a count and a chest's contents do not.
3. **Enforce fairness at the door, not in the producer.** The observer is fair by construction (rays), and the memory still refuses an unfair or unverifiable observation and counts the refusal. The count is the evidence that the rule held.
4. **Isolate by construction, in three places** (name, header, handle), and test the failure you fear (identical coordinates, a copied file), not only the happy path.
5. **Files without provenance must be claimed once.** Imported legacy records had no world id; the first claimant owns them.

Minecraft-specific: block/family classification, crop-food rule, the 20-minute chest staleness inherited from `autopilot/memory.js`.
