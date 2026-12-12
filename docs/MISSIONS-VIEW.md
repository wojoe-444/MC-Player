# The Missions page: a phone view of missions, routes and decision evidence (issue #459)

Roadmap #439, release R3 "Imagination". Code: `dashboard/missioncast.js` (the builder), `GET /api/missions` in `dashboard/server.js`, and the page in `dashboard/web/src/pages/Missions.tsx`
with `components/MissionsPanel.tsx`, `RouteMap.tsx`, `DecisionTrace.tsx`, `lib/mission.ts` (types in `types.ts`; the bundle in `dashboard/web/dist` is rebuilt and checked in).
Tests: `test/dashboard.missions.test.js`, fixtures `test/dashboard.missions.fixtures.js` (two invented agents; no server, no Minecraft, no network, no live data).
To look at it: `node scripts/missions-fixture-server.js` serves the real dashboard on `http://localhost:8791/#/missions` over the synthetic fixtures (the folder is a fresh temp dir).

**What it is.** One read-only view per agent: the mission and its prerequisites and budgets; the routes and places it knows; a timeline of decisions; how fresh its beliefs are; what it has promised;
what is still broken; and, for any decision, the chain **evidence, decision (with the alternatives), result (and whether anyone checked it), belief**. **What it is not.** A remote control, a live feed
of the world, or a scoreboard. It never writes a file, sends a message, moves a bot or starts a process, and it has no button for any of that.

## Sources (all files a bot already writes; nothing new is asked of the bots)

| Section | File (under `<bot dir>/brain/state/`) | Written by |
| --- | --- | --- |
| Heartbeat, position, step | `views/latest.json` | the status writer (the same line the other pages use) |
| Mission, prerequisites, budget, trip stage, history | `autopilot-missions.json` (validated with the mission code's own `normalize`; bad records are counted, not shown) | #444, #446 |
| Held steps ("reopens when ...") | `autopilot-retry.json` | #445 |
| Decisions, alternatives, results, interruptions | `runlog/trace.jsonl` (newest 1 MB), read with the contracts library's `replay.reconstruct` | #441, #458 |
| Places, walked legs, hazards, resource sites, map corrections | `memory/world/<world>/<player>.json` | #448 |
| Verified and blocked routes | `memory/travel/<world>/<player>/travel-network.json` | #449 |
| Beliefs, lessons, promises, belief changes | `memory/consolidate/<world>/<player>.json` | #450 |

A store folder can hold several worlds and players. The page takes the newest file whose header names **this** agent and never another player's (tested).

## Honest states

* **Connection** comes from the heartbeat only: `live` (at most 150 s old), `stale` (up to 20 min), `offline` (older), `unknown` (no heartbeat file: nothing says whether the agent runs). The labels describe silence, not knowledge about the process.
* **A mission is only "active now" for a live agent whose checkpoint was saved in the last 5 minutes.** Otherwise the claim is `lastKnown` ("last known active, saved 3.0 days ago") or `stale`. The overview card and the banner say so before any detail.
* **A missing source is `unknown`, never zero:** no trace means decisions are unknown (the failures card says that), no belief store means confidence and promises are unknown, a torn or oversized file is `unreadable` or `too-large`, a newer format is read read-only with a note. The "Where this page got its facts" panel lists every source with its state and age.
* **Beliefs age:** confidence is `cf * 0.5^(age / half-life)` with the stores' own half-lives and thresholds (fresh at 0.35 and up, stale below it, expired below 0.08). Old things are dimmed on the map and listed first under "Doubt these first".
* **Belief links say how they were made.** A belief change is shown under a decision when it is about the same step (`same step`) or only happened soon after it (`same time window only`, within 10 minutes). With stores readable and no link the page says "none recorded ... not proof that nothing was learned"; with no store it says unknown; for a decision with no result yet it says pending.
* **Results say who checked them:** `checked` against the world, `self` (the code that acted said so), or not checked.
* **A failure stays open** until something answers it: a hold until its time or a reopening condition, a failed or aborted decision until a later success of the same action (or a resume), an ended mission until a later mission of that kind starts, a lesson while it is active.

## Privacy and control (what is kept out, and how)

* **An allow-list, not a filter:** every field that leaves `missioncast.js` is named in the code and passed through the contracts redactor (secrets, e-mail addresses, private-message lines) plus an absolute-path scrubber (`[path]`). Objects (`facts`, `expect`, `evidence`) are cleaned key by key (keys naming a secret, a chat, a message or a thought are dropped). Raw records are never passed through. Chat logs, `outbox.txt`, journals and model text are never read.
* **Private beliefs and promises** (`vis: private`, which is the default for promises and told facts) are counted ("1 private open promise") and never quoted, including in the replacement log.
* **The viewer has no controls.** The page makes one request, `GET /api/missions`, polled every 10 s; the route answers GET only (POST, PUT, PATCH and DELETE get 405); the page code contains no form control, request method, stream or other endpoint, and the built `Missions-*.js` chunk is checked for the same (all asserted in the tests). The rest of the dashboard server is unchanged, including its existing schematic-agent endpoints, which this page never calls.
* No world, player or folder name from the request reaches a file path: the bots are the two fixed ids of the server.

The dashboard only links a correction to an explicitly public fact that still exists. It omits historical values because the correction log does not record their individual privacy settings. Told and private map places are excluded.

## Evidence (what the tests prove, 16 tests on synthetic fixtures)

`NODE_PATH=<a node_modules> node --test test/dashboard.missions.test.js`

two agents (live and current versus three days silent and last known); unknown versus zero for every missing source; an agent with no files; heartbeat boundaries, an old checkpoint and a clock in the future; a fully traceable failed chain
(facts, three candidates, an exclusion with its rule, forecasts, the selection, expectation, a verified failure, step-linked and time-linked beliefs, rejected corrections not shown as changes); interrupted, resumed, unfinished and no-store chains;
unresolved failures (live hold shown, expired hold, resolved failure and superseded mission not shown, an unanswered failure kept and linked); shared and private promises; stale beliefs first; places, verified and blocked routes, a hazard (a mob sighting is not one) and resource sites;
another player's file and a newer-format file; privacy (seven planted secrets: chat, token, private promise, told fact, reasoning, Windows path, e-mail address; none in the output; the field allow-list); torn and hostile files with the output bounded (40 chains, 60 timeline rows, under 400 KB); the HTTP route and its refused methods; and the no-controls check on source and bundle.
Layouts were checked by hand with the fixture server in a real browser at 390 px (iPhone-size, both agents, route and decision drilldown as a bottom sheet) and 1440 px (two columns, side sheet), in light and dark themes, with no horizontal overflow.

## Limitations (honest)

* **Fixtures only.** No real bot, bed run or live file was read. The real files may differ from the fixtures in ways the code tolerates (it skips what it cannot read) but this was not observed; a first look at a real folder is the next check.
* **Today's producers are thin** (see `docs/EXPERIENCE-MEMORY.md`): real runs write few `abandon`, `fact` and `promise` events, so beliefs and promises will often show as unknown or empty. That is the truthful display, not a bug in the page.
* **Belief linking is heuristic.** A link by step name or by a 10-minute window can attach an unrelated change or miss a real one; the label says which rule was used. The journal and the stores carry no decision id, so a stricter link needs a producer change (not done here).
* **The route map is a top-down sketch of the overworld only** (other dimensions are left out), uses cell clusters of 16 blocks for resources, and draws straight lines between route ends, not the walked polylines. Hazards that are mob sightings (they lapse in minutes) are not drawn.
* **Prerequisite status is as saved.** The mission checkpoint does not store whether a prerequisite holds now (the bot rechecks against its bag), so the page labels them "as saved". Trip progress counts what the checkpoint recorded.
* **Time is the server's clock** for every age; if the dashboard host and the bots' host disagree, every age shifts together. Files are re-read at most every 3 s and large files (over 24 MB) are not parsed.
* **Layouts were verified in one engine** (Chromium-based Edge) by screenshots, not on a physical phone and not in Safari or Firefox. Accessibility was designed for (roles, labels, 44 px targets, a text alternative to the map) but not audited with a screen reader.
* The page does not deploy anything; the phone-launchpad button and the tailnet were not touched.
