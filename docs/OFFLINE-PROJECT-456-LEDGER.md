# Placement records across solo restarts, 12 December 2026

Both standalone development runs passed 13/13 checks each on clean commit `07984983cddb3c9d423d90d8d912445c65221ac9`. All 89 placements have distinct recorded positions within their respective builds. The [earlier matrix](OFFLINE-PROJECT-456-MATRIX.md) had 59/60 and 28/29. Its raw placement rows were short one oak plank each.

## Reproduction and change

On parent `8433266` with only the new ledger test applied, the child observed the plank in memory, exited immediately without shutdown or a timer tick, and the fresh store returned `undefined` instead of `oak_planks`. This reproduces a sufficient cause. The old runs cannot establish exactly when their clients saw the server updates.

The ledger now flushes pending rows in order when it accepts a new placement. It uses the existing synchronous append and retry buffer. Duplicate notifications, wire intents and retrospective space claims do not trigger extra writes. The test checks one raw placement despite two notifications and no entry for an unanswered request. No positions were reconstructed. Other actions still use batching. A kill before confirmation or during the write, failed I/O and power loss remain outside this guarantee.

## Repeat

On Windows set `NODE_PATH` and `MC_OFFLINE_MODULES` to `C:/Users/walte/Downloads/MC-Player/node_modules` and `MC_OFFLINE_VENDOR_MODULES` to `C:/Users/walte/Downloads/MC-Player/vendor/node_modules`. Run serially from the clean implementation commit.

```
node --test test/ledger.test.js test/project.*.test.js test/offline.project-*.test.js test/offline.bed.test.js
node tools/offline/bed.js project observatory restart
node tools/offline/bed.js project mining-base restart
```

126 focused tests passed before commit. Both field commands exited 0 with normal lock and live-game guards, no overrides, skips or retries. Disposable localhost solo v1, legacy flat world and bot seeds 7, autonomous hillclimber, planner off, 900 s limit each, $0 budget and no paid calls. Bed `e3c6f82de4-c29cf6b1b672`, Node 22.23.5, Java 21.0.7, Minecraft 1.21.6, Mineflayer 4.39.0. The restart trigger, judge, guards and scoring were unchanged. No held-out trials or claims of broader #439 or #456 acceptance.

| Project | Condition key | Directory under ~/.mc-player-offline/runs/ | Interrupt (s) | Finish (s) |
| --- | --- | --- | ---: | ---: |
| Observatory | `33e9dbab3c0ce024` | `project-ab16a069-e646-41ec-bc46-9208b6f41576` | 133.687 | 196.657 |
| Mining base | `64e43865dcb3f03f` | `project-62765df5-0573-4907-a2e0-20f235120f37` | 12.976 | 63.037 |

## Independent comparison

I grouped the retained `bot-shared/ledger/*/OzoOffline.jsonl` rows with operation `p` by block name, checked the writer and counted distinct coordinate triples. The first number below is the server's used-item count from each “placed … once per cell” check in `result.json`. The second is the raw ledger count. Server statistics establish quantities. The ledger supplies positions, checked against the blueprint by the field diagnostics.

| Project | Cobblestone | Oak planks | Glass | Chest | Before + after restart |
| --- | ---: | ---: | ---: | ---: | ---: |
| Observatory | 40/40 | 8/8 | 12/12 | 0/0 | 1 + 59 |
| Mining base | 20/20 | 8/8 | 0/0 | 1/1 | 1 + 28 |

Zero counts for unused materials come from the server-based field counts. Each first row for a placement was the triggering oak plank, at (2,66,5) and (2,66,3) respectively, timestamped 112 ms and 257 ms before the restart-requested lifecycle entry. Both checkpoints still showed 0%. Each run changed wrapper and brain once, with no automatic or refused restarts. Both finished with a done checkpoint, no reported field gaps and one surface_blocks alert each.

## Cost and limits

The observatory took 14.951 s longer than the matrix restart and the base took 0.728 s longer. Both recorded a delta-mismatch (145.3 s and 24.6 s) followed by project-wait intervals of 14.872 s and 16.206 s in steps.jsonl. The old base also waited 16.056 s. The evidence does not identify the stale check or isolate the effect of writing on gameplay.

After the runs I timed Journal.flush() with performance.now() on one pending oak plank row at a time in a temporary local journal. After 100 warmups, 1,000 writes took 0.207 ms median, 0.250 ms p95, 0.577 ms maximum. This measures the whole append on this machine, without fsync. It excludes serialization and does not measure contention or the incremental cost over batching.
