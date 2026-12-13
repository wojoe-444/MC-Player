# Offline noPath narration timing at 37ea3f7

The installed pathfinder emits path_update synchronously from its movement tick after computing a path or continuing a search. In join.js the listener at line 830 attempts one timestamped appendFileSync to narration.log for every noPath, including nonempty paths. It catches write errors. The say filter at line 179 independently writes routine narration to the same file. The furnace, LOS, chat and navigation-test appends have separate triggers and files.

The brain attaches later in join.js. Telemetry records noPath and timeout in memory in onPathUpdate. Its synchronous flag append happens during analysis. Navigator.goto installs a per-call listener that finishes an empty failure and can follow a nonempty path pending replan, subject to its existing ladder checks. A slow narration append delays subsequent listeners and return to the tick. It does not measure search time.

## Reproduction

Run serially from the repo in PowerShell.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/nav.narration.test.js test/telemetry.test.js test/chat.legacy.test.js test/nav.module.test.js
~~~

Node 22.23.5 on Windows, 54 passed, 4 skipped by the legacy chat source extractor, 0 failed. The new tests both ran. Each uses 125 real Navigator calls toward an unreachable goal on a simulated stone platform. It extracts the actual join listener and say filter without running login or startup. Only the narration sink is stubbed. The production telemetry module uses a temporary directory. A monotonic wall clock brackets narration and telemetry inside the emission, ending before the per-call Navigator listener. The simulation virtualizes pathfinder time.

| Synthetic append waits | Measured wait sum | Sum of 125 listener intervals | Longest interval |
| --- | ---: | ---: | ---: |
| None | 0.01 ms | 2.93 ms | 1.15 ms |
| Four 10 ms waits and one 550 ms wait | 628.70 ms | 630.83 ms | 550.73 ms |

Waits occur every 25th noPath. OS scheduling can extend them. Both runs attempted 125 noPath lines in order with two routine lines, including a thrown append on attempt 60. All 125 calls returned no path. Both empty and nonempty paths occurred. Telemetry retained all 125 failures plus a separately injected timeout. Partial, success and timeout produced no narration.

This demonstrates propagation of imposed latency only. The count mirrors the historical report. The cadence, delay placement, terrain and task are synthetic. There is no measurement of historical disk latency, attribution of those five stalls, or production speedup estimate.

## Why production stays unchanged

An independent async noPath queue can be overtaken by say. Sharing a serialized queue fixes that ordering but creates pending records. Even one delayed operation here exceeds the 500 ms exit timer in the join.js end handler. A pending asynchronous append can be interrupted by process.exit. Extending shutdown to drain changes reconnect timing. The supervisor in run.js can also kill the child directly on restart. Retrying an in-flight append synchronously risks duplication or reordering.

Under sustained slow writes a bounded queue must eventually block producers or discard records. Scheduling synchronous batches on a later turn still blocks control processing during the batch. A worker faces the same backlog and shutdown constraints. The existing synchronous path already risks interrupted writes on forced termination, but leaves no queue of previously returned callbacks. Preserving that property, the exit schedule, counts and control responsiveness together requires a broader decision on delivery guarantees. No runtime change was made.
