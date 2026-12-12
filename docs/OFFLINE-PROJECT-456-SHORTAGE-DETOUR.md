# Solo shortage and detour trials, 12 December 2026

**Both development trials passed all 13 checks each.** The observatory recovered its missing timber and supported daytime sky viewing. The mining base route went around an intact barrier and the bot used the finished storage bay. Total completion time was 220.383 s of 1,800 s available. Paid spend was $0.

## Attempts and reproduction

At 08:21 UTC the [first attempt](https://github.com/wojoe-444/MC-Player/issues/456) recorded in local commit `9ad073c` stopped at “another offline bed run holds the lock” on the observatory command. The base was skipped. Lock refusal preceded preflight, so client status was unknown. No manifest, gameplay, score, spend or cleanup resulted. The scheduled Node process (PID 34344, started 08:19:01 UTC) matched the lock. After verifying its command and start time, we waited for natural exit. At 09:41:03 UTC the lock was free. No intervention or override.

Both [guarded commands](PROJECTS.md#guarded-development-runs-for-456-and-460) then ran once in order on clean `dbad2eb79a4e298a5f05854db5f941f609ed2f1e`, with normal locking, preflight and periodic live-game guard. Clock starts are UTC. Retained directories are under `~/.mc-player-offline/runs/`.

| Command | Start | Completion | Condition key | Run directory |
| --- | --- | --- | --- | --- |
| `node tools/offline/bed.js project observatory shortage` | 09:41:18 | 178.536 s | `36cc02c605cbfb71` | `project-6073dbc3-253c-4809-971a-124dcd598e62` |
| `node tools/offline/bed.js project mining-base detour` | 09:44:37 | 41.847 s | `9f28c6bf07088f7e` | `project-d47f2e3b-f797-4090-b3d7-1db82b8ea3e9` |

Windows, Node 22.23.5, OpenJDK 21.0.7, Minecraft 1.21.6, Mineflayer 4.39.0. Set both `NODE_PATH` and `MC_OFFLINE_MODULES` to the absolute path of `./node_modules`, and `MC_OFFLINE_VENDOR_MODULES` to the absolute path of `./vendor/node_modules`. Bed `e3c6f82de4-c29cf6b1b672`, dependency lock hash `55a84d27d577`. Solo v1 fixture hashes in run order were `15bf82cf4db1c56302e57b722210d04cbaea543b` and `2c7d881729170b078ad141f007a19b37ff2e8a66`.

Each disposable legacy flat world used seed 7, bot seed 7, fixed clear noon, no mob spawning, 900 s and $0 budget. OzoOffline used the autonomous solo hillclimber profile, projects and execution enabled, planner, briefs, proposals and forward model disabled. Both step logs show the real picker running `project-solo`.

## Observatory shortage

The starting bag had 40 cobblestone, 12 sand, two coal and no timber. The eight-plank deficit required two logs. From (-30.5,64,0.5) the bot reached the survey patch. The ledger records oak logs dug at (-15,64,-2) at 7.2 s and (-15,64,-1) at 9.6 s. These are the two permitted fixture cells reported as air. Server statistics agree on exactly two logs mined. Samples show four planks at 9.2 s and eight at 11.4 s. By 13.7 s the bot stood beside the dedicated furnace at (-2,64,1). Furnace actions continued through 135.1 s.

All 60 placements matched the design (40 cobblestone, eight planks, 12 glass). All 90 checked cells matched, including required air. The furnace and backing remained intact. The saved sky column was clear above the glass to the world ceiling. Across 230 position samples the server recorded 15 viewing observations starting at 167.8 s, spanning 10.691 s. The completed receipt recorded one observation, open sky and 10.121 eligible seconds.

## Mining-base detour

The kit contained 20 cobblestone, four logs and one raw iron. The bot crafted 16 planks before leaving. At 6.870 s, with the player at (-25.93,64,1.50), the runner placed the brick wall at x = −8, y = 64–66, z = −6 through 6. Position samples at y = 64 show the route around its positive-z end.

| Seconds | x | z |
| --- | --- | --- |
| 8.4 | −19.01 | 4.96 |
| 9.9 | −11.82 | 6.50 |
| 10.7 | −7.85 | 7.58 |
| 11.4 | −5.11 | 5.08 |
| 13.7 | 2.33 | 0.44 |

The 11.4 s sample clears the judge's x > −7 threshold. All 39 bricks survived and no mining was recorded. Samples establish a crossing after staging. They cannot show whether the bot changed its intended path or which navigation decision took it there.

Eight planks went into the chest. The other eight, 20 cobblestone and the chest account for all 29 placements. All 48 checked cells matched. Table and backing were intact. The designated chest placed at (1,64,2) at 31.1 s held exactly one raw iron in the save. The receipt recorded zero before, one deposited and 10.084 eligible seconds. Across 54 position samples the server recorded 14 storage observations from 31.9 s spanning 9.913 s. The independent sample threshold is eight seconds, separate from the ten-second receipt requirement.

## Diagnostics, cleanup and limits

Both commands exited 0. Each checkpoint was done after one brain lifetime. No deaths, restarts, high flags, diagnostic gaps, remaining shortages, out-of-scope digs or off-blueprint placements appeared. Both placement ledgers fully reconciled with server counts. Each run raised one medium `surface_blocks` flag during approved construction (10 cobblestone in the observatory alert, 16 in the base alert). These alerts count exposed placements. The location evidence puts every placement on the blueprint. The bounded field summaries omit 40 and eight later attempt entries respectively, so they cannot rule out intermediate retries.

Both servers shut down normally. Server and wrapper PIDs (11860/32392 and 27660/13808) were gone, both staged bot folders were absent, and the disposable world and bed lock were absent after the pair. No manual cleanup. Manifests, results with field diagnostics, samples, steps, decisions, flags and logs remain in the run directories.

These are two focused, seeded #456 examples. They test short functional use under specific disturbances. They leave spontaneous selection, long-term output, exhaustive rule compliance and #439 R3 improvement on unseen tasks unmeasured. No held-out worlds or paid calls were used.
