# Comparing obstacle lookups offline

Set `BOT_ROUTE_OBSTACLE_DIAGNOSTICS=1` alongside `BOT_ROUTE_EVIDENCE=1`. The existing evidence gate requires `BENCH_PORT`, a world ID beginning with `offline:` or `campaign:`, a known state directory and an absolute `BOT_ROUTE_EVIDENCE_FILE` outside it. The pair goes into that same JSONL stream. Keep the diagnostic unset for the strict #591 field protocol, which expects the exact original header.

The diagnostic does not enable routes or change which matcher runs. The optional header field `obstacleDiagnostics` reports the effective network settings after overrides. Its `proximity` boolean reflects strict boolean enablement and `cellSize` gives the grid width in blocks. The default width is 12. The existing episode mode still tells you whether the decision ran in shadow or could dispatch.

## Reading an encounter

Immediately before the normal hit, the production resolver looks up both keys on the same network. The two reads share a timestamp and create no records. Each `obstaclePair.cell` and `obstaclePair.proximity` contains the prior hit count (`hits`), whether a deadline is active (`cooling`) and a salted 16-hex-digit `keyFp` even for a miss. Key fingerprints use a separate hash domain from baseline record fingerprints. Compare keys only under the same private evidence salt. Neither raw keys nor the salt are written. A mode-off episode has no lookup. Treat a missing pair as unavailable.

| `obstaclePair.relation` | Interpretation |
| --- | --- |
| `agreement` | Both select the same key. Cooling can still differ because proximity honors compatible deadlines one floor away. |
| `cross-cell-merge` | Proximity selects an anchor under another cell pair. It uses that record alone, without adding the two counts. |
| `in-cell-split` | Proximity selects a distinct suffixed key in the current cell pair, possibly one already retained. |

Only the configured matcher records the encounter. The ordinary episode's hits and obstacle provenance describe that actual read after the increment. Baseline membership and retained-route credit still use the existing fingerprints and dispatch evidence.

This comparison asks what each lookup would return **given the history that actually exists**. Earlier decisions may already have combined encounters, created suffixes, changed deadlines or evicted anchors. The alternative history and its future decisions cannot be reconstructed. Two distinct nearby barriers approached alike can still match. A borrowed cooldown can also delay a different walk without borrowing its hits. Neither key agreement nor a merge identifies a physical barrier.

## Detached north-narrow check

For each active matcher, parse a fresh in-memory copy of the saved 50f7554 north-narrow training checkpoint (sequence 1) with a read-only store. Use the same private salt, an in-memory evidence writer, time 1797132079717, daylight 1000, eight bread and no hazard provider. Call production `createUse().prefer` in shadow from (-31, 64, -3) toward (28, 64, 0) after a stuck failure.

Both runs produced identical paired fingerprints, a cross-cell merge, zero cell hits and one proximity hit before recording. Neither lookup was cooling. Cell mode recorded hit one and stopped as non-recurring. Proximity recorded hit two and selected six shadow legs. The checkpoint bytes matched before and after. No walk was dispatched, so this measures neither arrival nor travel cost.

## Serial synthetic checks

```sh
node --test --test-concurrency=1 test/travel.evidence.test.js test/travel.obstacle.test.js test/travel.model.test.js test/travel.use.test.js test/travel.plan.test.js
```
