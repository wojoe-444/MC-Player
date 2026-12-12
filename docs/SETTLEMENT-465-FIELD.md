# Settlement v1 field report, 2026-12-12

Incomplete. The frozen revision failed the isolation check during startup. The only follow-up was a short test of the viewer fix. Neither campaign was resumed. No 145-minute result or settlement pass.

## Scope and evidence

Both runs used the ordinary guarded campaign command, Minecraft 1.21.6, legacy flat seed 7, bot seed 465, survival, board and negotiation. The proposals were identical after substituting campaign name, epoch-bound world ID and approval ID. Each approval covered two batches and the canopy at (10,64,0), the adjacent table, three crop cells at x 10–12, y 64, z 4, water at (13,63,3), stone backing at z 5 and the protected iron chest at (4,64,-3).

Each player started with 64 cooked beef and one oak log. OzoOffline started at (0.5,64,0.5) with the sole stone hoe, five seeds, six glass and one barrel, preferring supplier (+1) over baker (−1). SmeoOffline started at (0.5,64,2.5) with the table and opposite preferences. Both were willing. Neither received wheat, bread or iron.

| Campaign | Code | World | Approval | Run under ~/.mc-player-offline/runs |
| --- | --- | --- | --- | --- |
| settlement-465-93708cdd | 2d2848f | campaign:e22a1f6f33fae21e:1 | j2ce884fdfb68bca8feb6 | settlement-v1-20261212-230953 |
| settlement-465-93708cdd-b | b44e1c3 | campaign:d30e565864b032ea:1 | j1fb13feb3e94b9261a76 | settlement-v1-20261212-231247 |

Each run retains its manifest, result, server log, board journal and separate player samples, decisions, join tails and settlement traces. Saved player data and UUID statistics are in the respective campaign's first checkpoint.

## Frozen run

The runner supplied VIEWER_PORT=0. The spawn handler converted zero to 3007 via its fallback. Smeo's join log recorded a wildcard listener and Ozo's recorded EADDRINUSE. The OS showed PID 43900 (Smeo's board hello) listening on both 0.0.0.0 and :: at port 3007. The game and viewer are separate services. External access was not tested.

I requested an orderly campaign stop at 32 seconds. The listener closed. Checkpoint 1 verified (107 files, game tick 677). The manual stop counts as an intervention. Both players had 11 samples, full health and hunger at the last sample, zero deaths and zero restarts. Ozo crafted four sticks and Smeo one oak pressure plate, each retaining two planks. Both posted bids but the journal ended at sequence 10 before agreement. Smeo reported iron unavailable and Ozo declined the hoe request. The chest retained its iron. No travel to the site, leisure, harvest or bread was established.

## Guarded retest

Commit b44e1c3 skips viewer startup and the matching POV query for settlement clients only. The four offline settlement tests passed, including a socket-free spawn regression covering settlement, ordinary default and explicit viewer ports. No judge, lock, approval or scheduling changes.

The retest timed out normally at 303 seconds. Checkpoint 1 verified (146 files, game tick 6101). Both join tails were clear of viewer startup and bind errors. Socket samples showed only loopback listeners on 25630 and 25631 and none on 3007. After shutdown all three ports were clear of listeners and the bed lock was gone.

| Evidence | Ozo | Smeo |
| --- | --- | --- |
| Board | 15 events, one hello, supplier | 12 events, one hello, baker |
| Server craft counts | 4 planks, 4 sticks | 4 planks, 1 oak pressure plate |
| Server use counts | 1 barrel, 1 glass | 1 crafting table |
| Final inventory | 64 beef, hoe, 5 seeds, 5 glass, 2 planks, 4 sticks | 64 beef, 2 planks, pressure plate |
| Day 0 outing, time of day | 2003–2403 | 2003–2463 |
| Final sampled position | (−29.36,64,0.5) | (3.61,64,2.5) |

Both passed travel, recorded 87 samples each, ended at 20 health and 20 hunger, and had two idle flags each (weight 4), no deaths and no restarts. Both agreed to the split. The intact 27-event journal recorded both grounded refusals and no disputes. Ozo kept the hoe and the saved private chest still held one ingot. The work holds were released after the individual turns, but the site remained open. These refusals do not demonstrate disputed delivery handling.

Smeo's table turn at age 1548 observed placement but failed the final inventory delta check in brain/joint/actions.js. The next attempt verified at 1668 using the prior before-image. One server use and one saved table are consistent with delayed inventory confirmation. No duplicate placement or persistent blocker was observed.

The saved site also contained an empty barrel, one of six glass blocks, water and three untouched grass blocks with air above. Neither player logged another work turn during the observed leisure interval. One outing each cannot establish multi-day behavior. No seeds were used, no wheat was harvested or exchanged, no bread was made and neither player depleted starter beef. There was no deposit to trigger Ozo's planned restart. The intervention list was empty. Restart continuity, resumed state, completed construction and food production remain untested. The result is settlement-awaiting-resume. The short retest exhausts the authorized follow-up.

## Follow-up after the retest

The integrated fix also honors VIEWER_PORT=0 for ordinary offline clients and skips their POV requests. The bench preload suppresses viewer startup when running archived join scripts with port zero. Older archived senses modules can still attempt a local POV query. The bed version includes the preload to distinguish prior runs. These extensions have socket-free regression coverage. The five-minute gameplay result above used b44e1c3.
