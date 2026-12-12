# Free time with personal interests (issue #457, roadmap #439 R3 Imagination)

CLAUDE.md protects a slot of the bot's day that is its own. Until now the slot did one of three outings the bot named in its dawn brief. This adds **taste**: what the bot likes, what it noticed on its travels, and small projects it may choose to do because of that.
It is **opt-in, bounded and reversible**. With the switch off, `whimsy.js` runs exactly the step it ran before (the existing whimsy tests pass unchanged, and nothing is read, noticed or written).

## What was built

| File | What it is |
| --- | --- |
| `brain/autopilot/interests.js` | The model. Taste (five leanings, four habits), observations, an idea queue, the day's menu and choice, outcomes. One file per world and player. No bot, no world, no clock of its own. |
| `brain/autopilot/vista.js` | How good a view is from where the bot stands, from a line of sight to a ring of columns. Tags: `height`, `water`, `wide`. Reads only blocks the client has loaded. |
| `brain/autopilot/whimsy.js` | The same step, extended: the switch, noticing a view on a trip (a throttled `move` listener), the slot with a menu, and the old outings. |
| `brain/autopilot/plan.js` | One line: hot reload clears `interests` and `vista` with `whimsy`. |
| `<memory>/interests/<world-slug-hash>/<player-slug-hash>.json` | The saved taste, memories and ideas (`brain/state/memory/` on a live bot). Not committed. |
| `test/whimsy.interests.test.js`, `test/whimsy.interests.helpers.js` | The evidence (below): a block grid, a fake clock, a fake bot, traps on everything dangerous. |

Not touched: `pursue.js`, the project graph (`missions.js`, `mission.js`), the dashboard, `tools/offline`, `brain/memory`, `brain/pilot`, every live setting and profile.

## The switch

`AUTOPILOT_INTERESTS=on` (or `1`, `true`) or the file `brain/state/interests-on`. `off` (`0`, `false`) or `interests-off` always wins and is read within two seconds, without a restart. Default off. No world or player identity (`BOT_WORLD_ID`, `api.worldId`, `MC_WORLD_DIR`; profile name or username) means no memory starts, as for the world map (#448). Rollback is the switch; deleting `interests/` forgets the memories, and the taste comes back from its seed.

## The flow, as the bot lives it

1. **Noticing (on a trip).** At most every 8 seconds of real time, while 40 or more blocks from home, in daylight, healthy, fed and in the open, the bot looks at the view from where it stands (`vista.scan`). A real drop on part of the compass (`height`) or a shore (`water`) is saved as an observation: the cell, the day, the tags, the step it was on (`G.lastStep`), how far from home. It does not stop or detour. Two a day at most, one record per spot (8x6x8 cells), forty in all. Nothing is saved within 16 blocks of a private place (own or Walter's containers, places marked private; also `api.privateZones`).
2. **Ripening.** A memory is not an invitation the same day. After the player's own patience (Ozo two days, Smeo one, others one to three) and if it matches the taste (affinity at least 0.4), at most one new idea a day becomes a **revisit** idea ("go back to the viewpoint I noticed on day 3 while on a trip"). At most three open ideas.
3. **The menu.** In the slot (once per in-game day, daylight, healthy and fed: the old gates, unchanged) the bot is offered: its open revisit ideas, the old outings (`vantage`, `wander`, `home`; a brief's choice is a leaning, not an order), **rest**, **decline** (whenever an idea is on offer) and **drop** (for an idea it already chose). Rest and decline are never removed, whatever the cap. No brief is needed (the slot is the bot's); a brief that chose `none` is still respected.
4. **The pick.** `G.whimsyChoose(menu, ctx)` first, if anything with a mind of its own supplies it (nothing does yet); an answer that is not on the menu is ignored. Otherwise a deterministic taste-weighted choice (leaning x affinity, a need for rest that grows with active days, a stubbornness that decides how readily it says no, and a small stable jitter from a hash of player, day and option, not dice).
5. **Written before it acts.** The decision and its reason are saved first (a revisit becomes `chosen`; a refusal snoozes the idea three days and closes it after the second; a drop abandons it). A crash on the way leaves the idea chosen, and it is the bot's to finish or drop the next day.
6. **The act.** A revisit is a walk (`dig:false`, 90 s) and a look-around. Arriving, it looks again with its own eyes; as good as remembered teaches it (`+0.04` to the matching leanings, `-0.02` if not), it marks the idea done. A walk that fails twice ends the idea (abandoned by circumstance); a third failure fades the memory. Rest is staying put. Decline is doing nothing about the offers. The journal gets the usual `whimsy` event (`choice`, `did`, `note`, `pos`, plus `idea` and `why`).

## Distinct personalities

Each player has five leanings (`heights`, `water`, `quiet`, `roam`, `tidy`) and four habits (rest every N active days, ripening days, how far it will go, how often it says no). Ozo and Smeo have a seed each (Ozo high ground and roaming; Smeo water, quiet and tidying). Anybody else gets a seed derived from a hash of the player id: 60 different ids gave 60 different seeds in the test. **The seeds for Ozo and Smeo were written by the implementing agent as a first draft; they are not Walter's words and are the first thing to change.** Lived experience moves a leaning at most 0.2 from its seed, and each keeps a floor (the larger of 0.15 and half its seed).

## A proposal is not a permission

* An idea has `needs`. The only need a chosen idea can have is `visit`. A **lookout** idea (a tidy bot that enjoyed a place would like a bench or shelter there) has `needs: ['build']`, is stored `blocked: 'needs-permission'`, is never on the menu and is refused by `commit` even if a driver names it. The module has no grant: `may(idea, action)` is true only for `visit` on an executable idea. Its words are a question, asked once (`asks()`, relayed as a note, no coordinates). Nothing here sends it to Walter or acts on an answer; an answer is a job for the existing approval path.
* A file cannot change that: on load a non-visit idea that says `chosen` is set back to `idea`, `blocked` is recomputed from `needs`, and `grants` is deleted. The tests make `S.mine`, `S.place`, `S.dig`, `S.take`, `S.openChest`, `bot.dig`, `bot.placeBlock`, `bot.activateBlock`, `bot.openContainer` and others throw, and every `S.goto` assert `dig: false`.
* Private data: observations near a private place are refused (`rejected.private`), notes go through the same scrubber as the experience memory (email, address, path, secret, token), ideas are built from fixed templates and a day number, and `digest()` has no coordinates, notes or private places.

## Cannot be optimized away

Enforced in data (a person who can change the code can change anything, see limits):

* Taste is written only by the bot's own visits and by `setTaste(.., {source: 'self'})`. Any other source (`score`, `reviewer`, `brief`, none) is refused and counted (`rejected.optimizer`). A self-set shift still stops at the clamp and the floor.
* On load the file is repaired: learned shifts clamped, junk records dropped, negative counters reset, permissions removed. The repair is counted and reported (`digest().repaired`).
* The slot cannot be put on hold: the brief's own checks already refuse it, and the step reads no score and no mission state (the test sets `G.mission` busy and `G.score` to minus a billion; the slot still opens).
* No other module reads taste. There is no reward, rank or utility for the hillclimber to climb. (Reading is possible only through `digest()`, which nothing calls.)

## Evidence

Fixtures only: no server, no network, no live data, no offline bed run. `test/whimsy.interests.test.js`, 18 tests including the integration check for changed privacy, dimension and daylight. Full suite before integration edits (base 88637f7 plus this change, Windows, Node 22): 283 files, 283 passed, 0 failed (`node scripts/run-tests.js`, with NODE_PATH pointing at the main checkout's node_modules). The new file was run alone five or more times with the same result. Commit: see `git log` for the commit titled "Let curiosity and personal taste generate optional free-time projects (#457)".

| Claim | Test |
| --- | --- |
| Distinct seeds: Ozo and Smeo differ on at least four of five axes; 60 derived players give 60 seeds | personas |
| One memory per world and player; a copied file, a torn file and a newer format are handled; a hostile id cannot leave the folder | isolation |
| Only fair sight, nothing private, scrubbed text, daily cap, one record per spot, bounded | observations |
| A cliff edge is `height` (rise 40), a shore is `water`, a flat field is nothing, a ring wall hides the view, unloaded ground says nothing | view |
| Off by default: no file, no listener work, old need() and old run(); off beats on (env and files) | off by default |
| The slot is the bot's: no brief needed, `none` respected, holds and focus no effect, old gates stand | the slot stays the bot's |
| **Found on a trip (day 3, 100 blocks from home, step `iron`), restart, not recalled on day 4, recalled on day 6, revisited by choice with `dig:false`, taste learned, restart again: everything is still there** | DEMO |
| The same memory is a different invitation to Ozo and Smeo (Ozo goes, Smeo stays home; a shore the other way round); over 30 days they spend the slot differently and both use it every day and both rest | personalities |
| Rest after enough active days, no walk | rest |
| Decline: the idea sleeps three days, comes back, two refusals close it, never proposed again; a pick not on the menu is ignored | refusal |
| Abandoning: two failed walks end the idea (reason recorded); the bot's own `drop:`; an outsider cannot abandon | abandoning |
| A crash after the decision leaves the idea chosen | a decision is saved before the walk |
| A build idea is only a question; no tool, no grant, tamper repaired | proposals are not permissions |
| Private place refuses, secrets scrubbed, nothing private in notes, journal, digest, ideas | privacy |
| Optimizer sources refused; clamp and floors under 200 bad visits; damaged file repaired; rest and decline always on the menu | taste cannot be optimized away |
| Caps keep the chosen idea's place | bounded |
| A second copy of the step takes over the listener; plan.js reloads all three files | hot reload |

## Limits and what is not proven

* **Never run in a world.** Not on an offline bed, not live. The view scan, the walk and the look-around have only seen invented terrain (a cliff, a lake, a plain). The thresholds in `vista.js` were set while writing the tests (a first guess failed on the fixture and was adjusted), so they have not been checked against anything they were not tuned on. Real terrain (slopes, trees, caves, night) is untested.
* **The seeds for Ozo and Smeo are the implementer's draft**, not Walter's. The choice rule is hand-made; its weights (0.25, 0.7, 0.55, ...) are untuned.
* **`G.whimsyChoose` has no caller.** Today the choice is always the deterministic rule. The hook is tested with a fake chooser; nothing yet lets the bot (or a driving agent) deliberate through it.
* **Questions are not routed.** `asks()` becomes a `G.note`. It does not reach chat, the outbox or Walter, and a yes does not unlock anything. That is deliberate, and is also a gap: a lookout idea can wait forever.
* **Cost not measured.** A scan is 24 columns with up to 52 block reads each and 24 line walks, at most once every 8 seconds on a trip; no timing was taken on a real client.
* **Revisit safety is the walker's.** The revisit goes through `S.goto` with its own safety (lava, mobs, drops). The menu and commit both check privacy and dimension. Daylight and health are checked again after choosing. Conditions can still change during the walk. Opt-in outings disable navigation escalation.
* **Taste cannot be optimized away by data, not by code.** A reader of the repository can still edit `interests.js`. The guard is that nothing in the loop has a reason or a door to do so, and tests that would notice.
* **Brief interplay changed slightly with the switch on.** With no brief the slot now runs (it did not before). A brief with `none` still closes it. With the switch off nothing changed.
* **Not wired to** the dawn brief request, the phone dashboard (#459), the experience memory's promises (#450) beyond the existing `whimsy` journal line, the project graph (#456) or the offline runner. Those need their own issues.
* **Interests do not generate pursuit goals.** Ideas are visit-only. Turning a proposal into a project needs permission from the existing channel and is not designed here.
