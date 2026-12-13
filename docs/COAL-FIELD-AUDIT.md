# Coal-field pre-slot audit (#555, #560, #563)

An independent review of the four `coal-field` arms (enabled, disabled, decline, changed) before the next isolated Minecraft slot. It covers code reading and synthetic checks only. No server, Minecraft, live data, held-out world or paid call was used. The evidence is in `test/offline.coal-field-audit.test.js`.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.coal-field-audit.test.js
```

## Follow-up before field play

The original audit at a845072 had six passes and four expected failures. All ten checks are now mandatory. The real picker with the original kit and inherited goals still reproduces both distractions. With a furnace and empty client goals the only eligible initial Ozo task in the stub world is wood-stock. The screen stays stone. The test now checks whether the actual gathering step is eligible, since the screen material alone cannot establish that.

The observer records health and food at fallback. The judge checks those values and the public radius for both controls. Missing readings give no credit. These synthetic checks leave actual idle timing and travel open for field verification.

## Original findings before the fixes

Two harness-side problems make every arm very likely inconclusive, and they would use up the slot. Neither needs a production change. A third gap in the judge lets a control pass without being a real control. Fix B1 and B2 before booking the slot. Fix J1 before reading any control result.

## Blockers

| ID | Where | What happens | Evidence |
| --- | --- | --- | --- |
| B1 | `coal-field.js` kit and stage | With the field kit (iron tools, no furnace, no cobblestone, no home), Ozo's real planner-off picker chooses `stone` first: `!S.has('furnace')` and less than 22 cobblestone. `S.gather(/^(stone\|cobblestone\|deepslate)$/, …, radius 40)` takes the nearest exposed, visible stone. On the flat stage, the only exposed stone is the opaque screen and the pedestal under the ore, 2.5 blocks from Ozo. Removing the screen exposes the ore to Smeo, whose world-memory observer has a 24-block range and stands 14.5 blocks away. After that `known` turns true and no trip, decline or disabled opportunity qualifies. Ozo also leaves the 6-block share radius while it mines. | The real picker in a child process returns `stone > wood-stock > pursue` for Ozo. The B1 `todo` checks that the stage blocks are not gather targets. |
| B2 | `bots/ozo/seed/brain/state/goals.json`, copied into the client by `prepareBot` | The seed goals (`diamond_pickaxe`, `enchanting_table`) make `pursue` eligible (iron pickaxe, 24 torches, food, `daylightOk` always true). Its diamond source descends toward y −54, with a 600 s budget against a 180 s window. This contradicts COAL-FIELD.md, which says no goal is supplied, and makes an idle gap near the ore unlikely. | Same picker output. B2 `todo`. |
| J1 | `coal-verdict.js` `needs()` and `gap` snapshot | The decline and disabled controls pass when Smeo's fallback happens 24.5 blocks from the public centre (radius 24) and 31.5 blocks from the ore. At that point the client's own `willing()` would already have refused for being outside the area, so the result does not show that the decline (or the missing flag) was the reason. Health and food are not recorded either, so the 18/14 gates cannot be checked. | The decline and disabled `todo` tests (synthetic traces the judge otherwise passes). |

## Suggested fixes

All of these are harness or judge changes. None of them is in this commit.

* **B1:** add `furnace: 1` to Ozo's bag in `bags`. `stage()` compares the full bag, so it picks this up. A test shows that a furnace plus empty goals leave Ozo with only `wood-stock`. That step fails fast on a treeless flat and cools down for 90 s, so the daytime fallback is reached near the ore. Changing only the screen material (for example to `stone_bricks`) is not enough. `stone` would stay eligible and fall back to digging a staircase down next to the stage.
* **B2:** have `prepare()` write `[]` to each client's `goals.json`, or leave the seed out for field clients. Then add a check that both clients start with no long goal.
* **J1:** record `health` and `food` in `snapshot()`. Then require them in `needs()` (≥18 and >14), along with a position within the policy radius of `publicCentre`, both for Smeo's control gap and for Ozo's disabled gap.

## Checked and found sound

* **Launch wiring:** `coal-field --run <arm>` accepts exactly three arguments and no generic flags. It creates a fresh `dev-01` campaign with `board: true`. The stored world (`id, seed, terrain, ores`) deep-equals `F.world`, so the runner guard passes. `saved`, `stopReason`, `seconds` and `r.restarts` are in scope where `complete` is computed. `collect()` runs before `cleanup()`, and the checkpoint copies the world rather than moving it. A missing verdict exits with 2.
* **Preload:** `run.js` spawns `join.js` with the inherited `NODE_OPTIONS`, so the guard (`basename(argv[1]) === 'join.js'` and `BENCH_PORT`) activates only in the game process. The cwd is the bot folder, where `collect()` reads `coal-events.jsonl`. The `tools/offline` and `test` folders are omitted from the client copy, and the observer loads from the runner path.
* **Install order:** `memory` and `nav` register before `board`. The teaching client installs synchronously inside board registration, and its writer check reads the header writers, not hellos. In the enabled arms `api.offerTeaching` is assigned before the observer's getter-only property wraps it, and nothing reassigns it. The real observer calls `mem.observeBlock` through the instance, so ordinary sightings reach the wrapper.
* **Role and consent:** Smeo (role assistant, fixed step list) has no eligible step with the field kit. It reaches the daytime fallback every ~5 s, which is a positive control for the natural opportunity. Policies are written with `wx` and refuse a second write. Decline goes through `willing()`.
* **Protection:** the zone file is `{x:0, z:0, r:46}` with no no-dig areas, and there are no containers. Daylight is frozen at 1000 (`doDaylightCycle false`), inside the 0–1800 window.
* **Viewer and network:** `VIEWER_PORT=0` survives `prepare()`, and the offline preload stubs `prismarine-viewer`. `BOT_DASHBOARD_PORT=-1` is set and the `dashboard` module is disabled in both profiles. The preload forces host `127.0.0.1`, offline auth and the bed port. The server binds `127.0.0.1`. The `pilot` and `router` modules (model clients) are disabled, and the brief and proposals are off. The other modules were not re-audited for network use.
* **False positives:** a trace with an `overflow` or `error` row, a non-isolated memory, missing fuel need or a learner close to the ore cannot pass. A survey goal in a control fails.

## Lower-risk notes

* Smeo's seed `site.json` (a live-world birch farm near x 142, z 416) is copied into the client. `site-work` stays inert because the arena zone refuses the gate. It is live coordinates in a disposable client, which goes against the "no work list" claim.
* The changed arm has a race between Ozo's journal write and its `published` record. The window is microseconds against a 500 ms poll, so it is negligible.
* A settlement run currently holds the bed lock. `coal-field --run` would print `not now` and exit with 2 until it finishes.

## Not proven

The picker results come from the real step list and picker with a stub bot. Whether `findBlocks` in Minecraft lists the pedestal first, and how long `pursue` actually digs, is inferred from code, not observed. None of this estimates how often a gap occurs once B1 and B2 are fixed.

## Transferable lesson

Before you stage a fixture for an autonomous agent, run the agent's real decision procedure against the exact starting state (kit, seeds, role) and list what it will do first. A fixture made of the agent's own work materials will be consumed as work. Seed state that the harness copies by default (here, long goals) counts as part of the fixture.
