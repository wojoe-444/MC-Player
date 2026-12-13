# Offline campaign server evidence across midnight

The 13 December 2026 settlement diagnostic crossed local midnight. The saved latest.log began after the requested restart. Using a teardown disconnect as the clock reference placed both teardown rows at minus 178 seconds. The historical diagnostic remains inconclusive. This change applies to future captures and to how the reader reports incomplete saved evidence. It does not reconstruct the missing record or rescore a run.

## Capture

For a two-player campaign, the runner writes server-lifecycle.json in the run directory during final cleanup. This includes a guard abort or an exception after the server manager returned. A refused or failed start never authorizes reading the shared server directory. The manager opens server/server.log for overwrite before spawning Java and redirects the child output there. That file spans Minecraft log rotation. No directory search, dated archive, decompression, timestamp-based file selection or concatenation is involved. Missing, corrupt and unrelated archives therefore have no effect.

The sidecar holds the run ID, play start in epoch milliseconds when available, startup and shutdown indicators, a truncation flag and ordered events. The reader recognizes vanilla server-thread logins and losses for the run roster and numeric overload warnings. Disconnect reasons are limited to Timed out, Disconnected and Other. Chat, addresses, coordinates, paths, arbitrary messages and unrelated accounts stay out of the sidecar. The runner reads at most the first 8 MiB and keeps at most 4,096 events. It discards a line cut by the byte limit. The reader limits the sidecar to 512 KiB.

The existing successful-run server.log copy of logs/latest.log stays unchanged and may contain private text. Keep run directories private. Capture is best effort. No additional raw logs are saved on failure. A hard process exit can bypass cleanup. Gameplay, checkpointing, scores and guard decisions do not depend on the diagnostic.

## Reading a saved two-player run

Run `node tools/offline/client-loss.js <run-directory> --json` or omit `--json` for the table. Inspect `summary.coverage` before interpreting counts.

- `source` identifies stdout, a legacy saved log, fallback to the saved log, or an invalid record. The reader checks sidecar identity and compares its clock with the result lifecycle when available. It never combines overlapping sources.
- `anchored` requires a play clock, the server startup marker, and each player's initial login near play start. The allowed window extends four minutes before play for the runner's join wait and setup, and two seconds after for clock precision. Local timestamps have one-second precision. Alignment assumes a fixed quarter-hour UTC offset and unwraps midnight. A backwards clock jump other than midnight invalidates alignment.
- When unanchored, observed losses remain countable. Absolute and relative times, host and client matches, and timing correlations are unavailable. The table shows dashes. A later login in a rotated suffix cannot establish the missing startup boundary.
- `complete` also requires shutdown, matched login and disconnect sequences, and no detected truncation. An anchored prefix can still supply useful rows. Check `issues` for missing evidence. These checks cannot detect every omitted line, such as a whole missing restart pair. Server coverage says nothing about independent host or client coverage. An absent host window or client lag record stays null.

## Synthetic verification

From the repository root with the project dependencies on NODE_PATH, run the following serial suite.

```
node --test --test-concurrency=1 test/offline.server-lifecycle.test.js test/offline.client-loss.test.js test/offline.client-startup.test.js test/offline.host-canary.test.js test/offline.settlement.test.js test/offline.campaign-run.test.js
```

The fixtures cover a pre-midnight restart and post-midnight shutdown, stale and damaged inputs, clock and roster gaps, privacy, bounds, ordinary legacy logs, fresh and resumed campaigns, guard abort and startup and cleanup failures. The server, bots and campaign data in these tests are synthetic. No live validation was performed.

## Retrospective validation on retained development records

During review, the server working directory still contained the stdout matching the [midnight diagnostic](SETTLEMENT-DIAGNOSTIC-2026-12-13.md). Running the new capture into a temporary directory with the reconstructed play clock recovered two initial logins, a disconnect at +242.551 s, a rejoin at +243.551 s and both shutdown disconnects at +721.551 s. Server timestamps resolve to seconds. The requested disconnect matched a 1,016 ms maximum worker gap and zero overlapping client lag rows.

The saved rotated suffix alone produced two unanchored disconnects with null times. The older 145-minute settlement log retained all 20 timeouts. No saved run was rewritten. Matching the retained stdout retrospectively does not exercise automatic capture during a new server shutdown or change the original inconclusive verdict.
