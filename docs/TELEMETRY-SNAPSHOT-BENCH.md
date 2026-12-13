# Telemetry timer, synthetic snapshot measurement

Base 01739e9, Node 22.23.5, installed Mineflayer and Prismarine for Java 1.21.6.
Run `node tools/telemetry-snapshot-bench.js` serially with the project dependencies on NODE_PATH.
Five warmups then 31 timed calls per case, stock first via the existing
`_disableFastScan` switch. The fixture is a four-column shaft with six states,
3,600 samples and 450 successful digs. Routine passes reuse one observer after
the first window. Each high pass starts a fresh observer with 12 noPath events,
so it writes a flag, a review window, a snapshot, summary and alerts. Timings
include synchronous writes to a temporary directory with reused filenames.
Observer setup, filling the ring and loading modules are outside the timer.

| Case | Stock median / p90 ms | Optimized median / p90 ms |
| --- | ---: | ---: |
| Cube alone | 14.406 / 15.099 | 2.726 / 2.931 |
| High pass including window | 17.675 / 19.949 | 6.134 / 6.847 |

Routine analysis measured 1.269 / 1.963 ms. Only new high flags enter the
changed code. The cube still visits 15,625 positions in order but formats six
blocks in this fixture. The first full read per state preserves existing property
filtering and palette order. Unknown readers fall back to per-cell reads.

The [iron diagnostic](OFFLINE-IRON-387C632-DIAGNOSTIC.md) times whole callbacks.
It does not establish whether either slow pass captured a snapshot. These local
millisecond savings cannot account for seconds of delay. If further attribution
is needed, prioritize separate timing of synchronous manifest checks, flag
append/trim, window and snapshot writes/retention, and summary publication
before changing any persistence semantics.
