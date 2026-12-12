# First real retained-versus-reset route pair for #453, pinned at 0f50bf4 (2026-12-12)

**One training run and one pair on one development world. This shows that the guarded route executor works end to end against a real Java server. It is not evidence that memory helps or hurts.** The report's own reading is `inconclusive` (1 cluster, the plan needs at least 6).

**What ran: a controlled walker, not free gameplay.** Each arm was driven by `tools/offline/lib/experience-walker.js`, a dedicated Mineflayer IPC child. It calls the frozen build's `Navigator`, `nav.travel.route` and `nav.travel.follow` directly, then a single plain non-escalating go-to (60 s). The bot's scheduler, `join.js`, autopilot, free time, chat, `prefer` and its recurring-obstacle threshold were **not running**. Nothing here says the bot *chooses* to reuse a route in normal play. It says the stored route is reloaded, planned, dispatched and walked when the walker asks for it.

## Setup

| | |
| --- | --- |
| Command | `node tools/offline/experience.js route --modules "$main/node_modules"` (with `$main` pointing to the main checkout and `NODE_PATH` set to the same folder), from a clean worktree at HEAD `0f50bf40a569bc9fe75513d3639a795a0bf203f8`. No code change before the run. |
| Frozen build | commit `0f50bf40a569`, digest `dc4cefb7c0fa21367b43284ac252f437b25536d3985510c9a730f178c4296d68` (946 files). The digest was checked before and after training and each arm. |
| World | Scenario `route-wall-v1`: a new flat world with seed 453001, Peaceful, created in the run's own workspace `~/.mc-player-offline/route-dev-lLHfTe/`. A stone wall fills x=0, y 64..67, z -6..6 on the direct line from A (-28,64,0) to B (28,64,0). No existing campaign, LAN world, live bot folder or held-out (`acceptance`) world was read or written. |
| Server | Bed `server.jar` 1.21.6, `server-ip=127.0.0.1`, port 25630, RCON 25631, offline account `OzoOffline`. All three server logs show only `OzoOffline joined/left the game`: no chat, no player commands, no movement warnings. |
| Bed sharing | Astra's four 15-minute iron arms (PowerShell driver pid 22884, `bed.js baseline` x4) held the bed from 04:54 to 05:55 UTC. I waited in the foreground, read-only, until that driver had exited and `bed.lock` was free (05:55:58). I did not touch Astra's processes or lock. The run took the lock with the normal `St.lock` (pid 34616), released it before the arms, and the harness took it again for each arm. Run 05:56:06 to 05:57:30 UTC, exit 0, lock released. My own child processes (node 34616, its javaw and walker children) were gone afterwards. Nothing else was stopped. The bed's `results.jsonl`, `run-cache.jsonl` and `verdicts.jsonl` were not touched. |

## What happened

| | training | retained arm | reset arm |
| --- | --- | --- | --- |
| Memory at launch | first life (empty travel network) | checkpoint state: `travel-network.json` with s3 (A to B) and s4 (B to A) | first life: `goals.json`, `profile.json`, `strategy.md`, `zone.json` only |
| Start (RCON) | tp to A, give 8 bread | pos (-26.5, 64, 0.5), bag `{bread: 8}`, matches the saved player file | the same position and bag |
| Decision | n/a | `route(B)` planned `[s3]` | `route(B)` gave `[]`, "not near the network" |
| Waypoint use | n/a | `memory-used s3` at t=0.09 s, dispatched (-28,64,0) = vertex 1 of 7 of the stored s3 line; `traverse s3` at 11.52 s; s3 walk count went from 1 to 2 | none |
| Final plain go-to | out to B in 11.3 s, back to A at 22.3 s | already at B: the recorder discarded it as "too short" | walked A to B itself, learned a new segment (also id `s3`, see below) |
| Server-observed end | B (27.4, 64, 0.3), then A (-26.5, 64, 0.5) | (27.5, 64, 0.5) at 11.81 s, `goal` from RCON Pos | (27.38, 64, 0.50) at 10.85 s, `goal` from RCON Pos |
| Deaths, digs, placements | 0 | 0 | 0 |

The trained segment s3 goes round the wall's -z end: its 13 points cross x=0 only at (0.7, 64, -6.4), in block z=-7. Its interpolated centre line never enters a wall cell. The reset arm's plain pathfinder found the same -z detour unaided ((-2.1, 64, -5.5) is its only point near x=0).

**Primary measure:** seconds to goal: retained 11.81 s, reset 10.85 s, difference **-0.96 s (retained slower)**, 1 cluster, `inconclusive`. Both arms reached B. No obstacle failures, deaths or rule breaches.

## Independent audit (42/42 checks pass)

`independent-audit.js` in the evidence folder is a separate read-only script. It does not reuse the harness's own validity checks; it re-derives each claim from the files. Output: `independent-audit.json`.

* **Actual waypoint use (retained):** the trained key reloaded, the planner chose exactly the trained key, and a `memory-used` event fired for it. The dispatched target equals a vertex computed by `waypointsOf` from the checkpoint's own stored s3 line. A `traverse` event followed, and the post-run network records a second successful walk of s3. The final plain go-to was discarded as too short, so the arrival at B is owed to the follower.
* **Server-observed arrival:** both arms' `goal` events come from an RCON `data get entity ... Pos` sample within 2 blocks of B's block centre at y=64 (0.0 vertical error), taken after the walker said `done`.
* **Matching inventory:** RCON inventory `{bread: 8}` in both arms, equal to the checkpoint's player file and to each other. Same world key (`world:c116bd0c...`) and the same 480 s limit.
* **Reset isolation:** the fork audit passed. The reset state hashes as first life at fork, at launch and in the result. At `ready` the reset arm had 0 segments, and its decision was empty. It emitted no `memory-used`. Its launch state has no `travel-network.json`, no file byte-identical to the retained network, and no trained key string.

## What this does and does not show

Shown, at 0f50bf4, once:
* The guarded executor runs on the shared bed without competing: it waited for the lock and preflight, ran on localhost only, and cleaned up its own children.
* A route learned in training survives a campaign checkpoint and a fork. It reloads under the same world and player identity, and is planned and physically walked in a new server process. The memory-less fork has none of it.

Not shown:
* **That memory helps.** One pair, one world, one course. On this course the plain pathfinder solves the wall in about 11 s without help, so the pair mostly measures follower overhead: seven stop-and-go vertices (`GoalNear` 1.5 each) against one continuous path. A course that can show a benefit must be one the memory-less go-to fails or takes much longer on. Pilot it with reset-only runs before pairing.
* **Free gameplay.** See the box at the top: the scheduler and `prefer` were not involved.
* **Every vertex dispatch.** The walker records only the first dispatch per segment, and here that is vertex 1, the start point. Full traversal rests on `follow` returning ok, which needs every vertex's `gotoOnce` to succeed and the bot to end within 3.5 blocks of the last point, and on the network's walk count. I found no per-vertex observation.
* **Noise.** No placebo pair and no second history: the -0.96 s has no error bar.

## Findings about the executor (documented, no code changed)

1. **Segment ids are network-local counters, not identities.** The reset arm's own new segment is also called `s3`, and so is the trained one. The route command uses these ids as its exposure keys (`--exposure route-revisit=s3`). It also guards retained reloading by id inside one world and player network, which is sound here. A text search for `s3` in lived files is weak evidence, though (gap 4 in `docs/EXPERIENCE-EXPERIMENT.md`). My audit therefore checked use by content (dispatched waypoint against the stored line) and isolation by file presence and hash, not by id.
2. **First-dispatch-only instrumentation** (above). Recording every dispatched vertex, or sampling the bot's position during `follow`, would turn "the follower returned ok" into an observed path.

I did not fix either in code. Both would change `tools/offline/lib/experience-*.js`, which is inside the frozen build's digest. This evidence is meant to stay pinned to 0f50bf4, and neither finding gave a wrong result in this run.

## Files

`2026-12-12-experience-route-pair-0f50bf4/`: `route-run.log`; `experiment.json` (the plan); `fork.json`, `audit.json`, `integrity.jsonl`, `report.md`/`report.json` (the harness's own output); `training/` (`result.json`, `trace.jsonl`, `walker.log`, `server.log`, the trained `travel-network.json`, `checkpoint-manifest.json`); `retained/` and `reset/` (`arm.json`, `result.json`, `trace.jsonl`, `walker.log`, `server.log`, `travel-network-after.json`, `state-files-at-launch.txt`); `independent-audit.js`/`.json`. The full workspace (94 MB, worlds included) stays at `~/.mc-player-offline/route-dev-lLHfTe/`.

The archived copies abbreviate the Windows home directory as `~`. Hashes refer to the original files. To repeat the 42 checks, run `node independent-audit.js <full-workspace> <repo> <output-json>` from the evidence directory with the original workspace available. The archive alone omits world and player files. Each walker emitted a Node deprecation warning and a warning about 11 physicsTick listeners. The run did not establish whether listeners accumulate over longer sessions.
