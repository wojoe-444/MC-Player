# Detour runner diagnosis and future field protocol

## What the interrupted series establishes

I checked the field report at d1d4585 and all eight entries in the SHA256 manifest for route-dev-fYcgCp. All matched. The series has one completed pilot, no training checkpoint and no matched pair. Nothing here changes qualification or supplies a score.

The reset-1 trace has gaps of 3.087, 5.276, 7.230 and 12.829 seconds. Reset-2 jumps from 42.814 to 70.624 seconds. Its walker timeout, decision and done messages reached the parent just before the latter reading. The unchanged paired measure rejects each trace with an observation gap. Pilot qualification has its own weaker sampling condition.

At 18:25:52 pilot 2 logged a flush completion and began stopping. The final all-dimensions line at 18:26:03 is 11 seconds into stopping. The transcript records a null exit code and no signal. The listener's final line is missing. Neither the save line nor the timing proves clean exit or identifies who terminated the process. Both pilots logged server lag. There are no scan start/end timestamps or command round-trip times to assign the stalls to one cause.

## Reproducible mechanisms

The session used to run a synchronous process census on the sampling thread every 30 seconds. Its Windows query can wait up to 60 seconds. That blocks timers, IPC and RCON callbacks together. Preflight still runs before play. The session now awaits an initial worker scan and runs the same classifier and query in a worker with at most one scan in flight. The parent checks for cancellation on each interval and drains any outstanding scan before accepting a result. Detection, exceptions and missing or malformed worker replies fail closed. A slow scan can still delay detection and cleanup.

The general bench stop path opens another connection, tolerates command errors and can force termination after 40 half-second waits. A successful route session now requests flush and stop over its existing connection, checks both replies and waits for the owned child's close. The session and series deadlines, interrupts and game monitor stay active. Monotonic checks also cover overdue timers whose callbacks have yet to run. The bench helper removes the matching registry record when called after close. Failed gameplay still uses ordinary cleanup.

Acceptance requires an unforced zero exit, no signal or child error, no logged error or fatal entry, and a player/world save sequence ending in all dimensions saved after stopping. A prior flush cannot satisfy that sequence. Existing checkpoint, launch, integrity and comparison checks still apply. This session code is also used by the learning bed. The English command replies and vanilla log format are assumptions to verify on the target installation.

## Verification and limits

The dedicated offline.experience-clock tests use synthetic fixtures and real Node timers. A simulated child exits after 20.5 seconds and closes later. A worker blocks for 3.3 seconds while the parent samples at 450 ms intervals. The same measure accepts those readings and rejects an injected 3.001-second gap. Other cases cover interruption, budget expiry, guard failures during launch and teardown, command failures, incomplete saves and invalid process outcomes. The staging dry run covers all three courses.

No Minecraft or bed session was run. These tests cannot establish real server command latency, save reliability, available machine capacity or route performance. RCON stalls, synchronous trace writes, OS scheduling and server lag can still cause genuine gaps. No samples are interpolated or backdated.

## Future field protocol

Only a separately authorized new series could validate this change. Keep the interrupted series intact. Follow [the fixed series protocol](DETOUR-SERIES.md) from one clean commit, record the runtime and dependency path, and finish the dry run and serial tests including the clock suite before play. Avoid concurrent test load. Retain the normal lock, preflight, loopback binding and live-game checks. Use the existing order, controls, pilot gates, gameplay limits and shared 2400-second budget.

Capture the complete console output, workspace paths, traces, server logs, results, integrity records and final summary. Check save ordering, exit diagnostics, maximum sample gaps and terminal readings. Record missing results as missing. Stop on errors, retain failures and skips, and verify release of owned resources. No retries, substitutions or extensions. Only completed pairs passing the unchanged comparison support a finding.
