# Solo construction retest, 12 December 2026

**Both development runs failed the unchanged judge** (exit 1, `bot-failure`). Both finished construction and demonstrated use. The sole failed check in each was `no deaths or high severity flags`. Deaths were zero. Each recorded one high-severity `oscillating` flag during productive work.

| Trial | [#524](OFFLINE-PROJECT-456-FIELD-TRIALS.md) at 900 s | Required blocks now | Server use span | Eligible receipt | Completion |
| --- | --- | --- | --- | --- | --- |
| Observatory, stocked | 8/60, no use | 60/60 | 9.905 s | 10.119 s | 197.754 s |
| Mining base, restart | 2/29, no use, unapproved mining | 29/29 | 10.670 s | 10.114 s | 48.858 s |

## Conditions and evidence

Clean local HEAD `38d235abe8f17b50ff5e534dd156f163955f3e35` includes #525 and the project scope fix. Each manifest matched its #524 counterpart at `12cbfbe` in every top-level field except code and runKey. The trial judge, runner and telemetry detectors had no source diff. Bed `81017d4597-c29cf6b1b672`, Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7 and Mineflayer 4.39.0. Fresh disposable loopback legacy flat worlds, world and bot seeds 7, fixed noon, spawning off, OzoOffline, solo hillclimber with project execution and focus. Planner, briefs, proposals and forward model off. Model budget and spend $0.

Ran once each in order with the shared dependency paths, normal lock, preflight and live-game guard. Both kits passed. Local run directories under `~/.mc-player-offline/runs/` retain manifests, results, samples, steps, flags and server logs. Clock starts are UTC.

| Command | Start | Condition key | Directory |
| --- | --- | --- | --- |
| `node tools/offline/bed.js project observatory stocked` | 08:03:25 | `0fac36a0e816219f` | `project-31410346-0b00-41e6-8a1d-1cff762fd6aa` |
| `node tools/offline/bed.js project mining-base restart` | 08:07:11 | `64e43865dcb3f03f` | `project-23b7972c-b2f7-450f-8898-f24876e22411` |

Read temporary checkpoints, safety logs and saved regions before cleanup. Region writes lagged live play. Final cell counts use the independent saved-world judge, including required air. Inventory times below are sampled elapsed seconds.

## Observatory

Across 253 samples, two logs yielded eight planks by 5.3 s. The kit included 12 sand and two coal. Glass rose from one at 22.9 s to 12 at 133.1 s. At 08:06:31 UTC the save showed the complete roof and lower wall, with three upper wall blocks still missing. The former torch conflict at (4,64,4) held cobblestone. All 64 torches remained. Final usage matched 40 cobblestone, eight planks and 12 glass with no surplus project materials or mining.

The checkpoint went from building through unmeasured to warming at 08:06:33. The viewing cell (2,66,2) held glass and the column above was clear to the build limit. Fourteen qualifying observations from 187.849 to 197.754 s verified the player looking up from (2,64,2). No scope breach was evident before starting the second trial.

## Mining base

Across 63 samples, four logs yielded 16 planks by 6.1 s and a chest appeared by 11.5 s. At 12.982 s the server saw the plank at (2,66,3) and air at (0,64,0). Both checkpoint percentages still read zero. The save at 08:07:24 showed only that roof plank. One requested restart at 13.1 s changed wrapper PID 29960 to 31104 and brain PID 19940 to 30492. The server recorded disconnect and rejoin at the roof footprint. Seven planks at 13.0 s became six by 19.9 s. By 08:07:39 the save showed all six roof planks and cobblestone at (0,64,3). The composite restart check passed.

At 08:07:31.066 the safety log recorded a torch at (2,64,4), confirmed in the save. This was one row beyond the protected footprint, consistent with #525's safety fallback. The old conflict at (2,64,3) held cobblestone. This external placement explains the 63 remaining torches. The layout judge does not certify every off-site action or independently establish torch authorization.

Final usage matched 20 cobblestone, eight planks and one chest. The ore left inventory by 38.2 s. At 08:07:59 the saved chest at (1,64,2) held exactly one raw iron in slot zero, confirmed by the final judge. Fifteen qualifying observations ran from 38.188 to 48.858 s after the trial began, all in the replacement process. No mining, diversion into tool production or misplaced storage was evident.

## Why the verdicts stayed red

Both step logs showed only `project-solo` and `project-wait`. Both stall scores were zero. Each medium `surface_blocks` flag ended on a required cobblestone cell, respectively (4,64,0) and (3,65,0). The high flags covered these 30-second windows, identified by their UTC end times.

| End | Step at end | Path / extent in blocks | Reversals | Goals | Placement events |
| --- | --- | --- | --- | --- | --- |
| 08:06:15.338 | project-solo | 71.5 / 4.1 | 20 | 22 | 33 |
| 08:08:00.524 | project-wait | 27.1 / 2.0 | 7 | 5 | 29 |

Both windows recorded zero digs and 0% busy samples. The detector uses movement for the trigger and reports work separately. Placement events need not correspond one-for-one to new cells. The mining flag ended during waiting but covered construction too. Progress rules out a sustained construction stall here, while unnecessary movement remains possible. Evaluate movement alongside verified progress over the same interval before drawing conclusions about wasted work.

The bed recorded 198 and 49 seconds, 247 total. No skips, guard stops or harness errors. After each run the disposable world, staged bot and lock were absent. All recorded server, wrapper and brain PIDs were gone at verification. Bed status was usable with zero acceptance uses. These two observations cannot isolate the effects of the fixes, establish repeatability or satisfy #456 acceptance.
