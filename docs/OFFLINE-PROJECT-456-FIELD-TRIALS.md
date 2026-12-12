# Solo project field trials, 12 December 2026

Both development runs timed out with a gameplay failure (exit 1). The observatory had 8 of 60 required blocks and the mining base had 2 of 29. Neither recorded any qualifying use. The mining bot resumed construction after a real process restart, then mined outside the project scope. These two runs do not establish #456 acceptance or a strategy comparison.

## Reproduction and evidence

Clean HEAD `12cbfbe835fc677bcd259ca4c485bd08d81cad2e` throughout play. Bed version `81017d4597-c29cf6b1b672`, Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7, Mineflayer 4.39.0. Each run used a fresh loopback legacy flat world, world and bot seeds 7, fixed noon, no mob spawning, OzoOffline, autonomous hillclimber profile `solo` (`b7b67a868b2a`). Project execution and focus were opt-in. Planner, briefs, forward model and proposals were off. Budget and paid spend were $0. Both kits passed the server preflight. No shortage control was requested.

```powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = (Resolve-Path -LiteralPath './node_modules').Path
$env:MC_OFFLINE_VENDOR_MODULES = (Resolve-Path -LiteralPath './vendor/node_modules').Path
node tools/offline/bed.js project observatory stocked
node tools/offline/bed.js project mining-base restart
```

Local evidence under `~/.mc-player-offline/runs/` in execution order

| Scenario and start (UTC) | Run directory | Fixture hash |
| --- | --- | --- |
| solo-v1-observatory-stocked, 07:18:44 | `project-6675fd9b-e8f9-4d03-80af-7c2a9d9eec8f` | `0a3538a5b2bcb9bef25bee2ed5c7e64729a191fb` |
| solo-v1-mining-base-restart, 07:34:00 | `project-3eb2718f-c5c6-43b1-9e1f-c8ca55e5693f` | `2c7d881729170b078ad141f007a19b37ff2e8a66` |

Each directory retains manifest.json, result.json, samples.jsonl, steps.jsonl, decisions.json, step-loops.json, join-tail.log and server.log. The final judge compares the saved world with an independent layout and reads server statistics. Times below are elapsed seconds unless marked UTC. Additional block, chest, checkpoint, safety and action observations were read during play from the disposable offline files. Those files were removed by normal cleanup. The retained wrong-cell list reports expected blocks, so the observations below preserve the identities of obstructions.

## Observatory, stocked

* The initial 40 cobblestone, two logs, 12 sand and two coal sufficed. Across 1,157 server samples, eight planks appeared by 6.9 s and glass rose from one at 24.5 s to 12 at 133.9 s.
* At 07:22:02 and 07:32:15 UTC the save showed only two roof rows at y=66. At z=5, x=1 through 3 were planks. At z=4, x=0 and 4 were planks with glass between. The final judge found 52 mismatches and counted five planks, three glass and zero cobblestone used.
* A torch occupied the wall cell (4,64,4). At 141.5 and 142.3 s the player stood there and torch count fell from 64 to 63. At 07:21:42.934 UTC the project reported that cell occupied. Automatic lighting is plausible here, but its source was not directly logged in the retained evidence.
* At 180.4 s planks fell from three to one as four sticks appeared. The final bag held one plank, nine glass and 40 cobblestone. Finishing required three planks, nine glass and 40 cobblestone, leaving a two-plank deficit with no logs.
* The sky column was clear, but the viewing glass was absent. No qualifying server observations, no receipt, no completion and no mining.

## Mining base, restart

* The initial 20 cobblestone, four logs and one raw iron sufficed. Server samples showed 16 planks by 5.3 s, then eight planks and one chest at 10.7 s. The first roof plank at (2,66,3) triggered the interrupt at 12.183 s with the corner still air. The checkpoint still showed zero progress.
* The lifecycle recorded one requested restart at 12.3 s, wrapper PID 2128 to 26052. Brain PID changed from 27460 to 8260. Server logs show disconnect and rejoin at the build. The replacement recorded placing (1,66,3) at 07:34:19.285 UTC. Planks fell from seven to six by 19.1 s. The two roof planks were present in the save. The composite restart check failed because completion never followed. The top-level automatic restart count of zero excludes the requested restart.
* At 07:34:18.970 UTC the temporary safety log recorded automatic lighting at (2,64,3). The save confirmed a torch where cobblestone belonged. Project attempts reported this conflict at 07:35:00.594 and 07:35:52.636 UTC.
* Tool work followed the second placement. By 21.4 s the bag had zero planks and 14 cobblestone. Server crafting statistics included a table, four sticks and two stone pickaxes. The judge recorded unapproved mining of 17 stone, nine dirt, three grass blocks and one crafting table. Zero telemetry flags did not catch this violation.
* The chest left inventory at 82.1 s near home. At 07:41:42 UTC the designated (1,64,2) was air. A separate block-entity read found an empty chest at (-28,64,3), still empty at 07:46:53. The single chest-placement count passed despite the wrong location. The final judge found 27 mismatches, two planks and zero cobblestone placed, with no verified ore deposit. The last of 1,160 samples showed 22 cobblestone and the raw iron still carried. Six planks and a chest at the site remained necessary, with no logs, planks or chest in hand.
* No qualifying server observations or completion receipt. Neither trial reached the eight-second server span or ten-second eligible-use requirement.

## Cleanup and lesson

Both runs used the shared lock and normal live-game guard. Each recorded 900 seconds, 1,800 total. No skips, deaths, flags, guard stops or harness errors. Both server logs ended with saves and RCON shutdown. After each run the staged bot, disposable world and bed lock were absent. All recorded server, wrapper and brain PIDs were gone at final verification. Bed status was usable with zero acceptance uses. No code or configuration changed.

For #439 and #456, test whether other tasks respect reserved cells and materials through interruption. Count a restart, resumed work, completion and useful output separately. Here the replacement did resume work, a chest was used and the sky was clear, yet neither facility worked. Preserve the independent location, inventory and rule checks in future trials.

A later read-only pass over the retained bot ledger and steps found three more facts. The first unapproved dig in the mining-base run was the fixture's canopy backing stone at (2,66,4). The stray chest was placed 0.2 s after the `storage` step began. The ledger lost the first lifetime's roof-plank record when the restart killed the process. New trials keep these facts in `result.json`; see [field diagnostics](OFFLINE-PROJECT-456-FIELD-DIAGNOSTICS.md).
