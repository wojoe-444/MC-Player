# Periodic guard gaps during offline sampling

The [iron diagnostic](OFFLINE-IRON-387C632-DIAGNOSTIC.md) leaves the cause of the 115.728 s interval open. Two synthetic cases produce the same gap. Neither establishes what happened on that host.

Run from the repository root with `node --test --test-concurrency=1 test/offline.guard-cadence.test.js`. The [fixture](../test/offline-guard-cadence.fixture.js) runs source fragments from [runner.js](../tools/offline/lib/runner.js) in a VM with a virtual clock, fake command replies and synthetic check outcomes. It exercises the ordinary single-agent loop, sampleOnce and measuredWorldUp without loading the runner or guard modules. It drains pending callbacks even after an abort. All times below are simulated milliseconds.

## Measurements

| Input | First two ordinary starts | Call duration | Ordinary spacing | Largest spacing with sample timer |
| --- | --- | ---: | ---: | ---: |
| Immediate replies | 33,000 and 63,300 | 300 | 30,300 | 30,300 |
| Delayed position reply | 33,000 and 148,728 | 300 | 115,728 | 30,001 |
| Event loop unavailable during position read | 33,000 and 148,728 | 300 | 115,728 | 115,728 |

The strict greater-than comparison skips exactly 30,000. After the first check, 300 for the call plus 3,000 asleep plus a deliberately chosen 112,428 delay gives the observed spacing. The pending reply allows timer callbacks at 63,001, 93,002 and 123,003. Advancing the clock without dispatching callbacks prevents all three. In a separate control, a 15,605 call with immediate replies gives 30,605 between starts. Call duration includes synchronous query work and ends before the next sleep.

## What to change and measure next

The avoidable dependency is waiting for an entire sample before testing the deadline. A successful position read leads to five further sequential requests. [Server setup](../tools/bench/lib/server.js) sets a 180,000 ms timeout **per command** in [RCON](../tools/bench/lib/rcon.js). These awaits yield to the event loop, but the loop in the runner cannot reach its guard branch during the wait. A timeout also needs the event loop to fire. The sample timestamp precedes the requests and can substantially predate receipt.

The test-only candidate arms a one-shot timer during each sample, shares the last guard start with the ordinary post-sample check and re-arms from the actual start. Keep the existing predicate, synchronous decision, failure handling and post-sample check. A positive or throwing second check at 63,001 ends the synthetic run at 63,301, discards the pending row and prevents subsequent requests even after the reply arrives. A simultaneous reply and timer produce one check. Before integration, verify real cancellation and cleanup of the outstanding request, supervisor shutdown, error propagation, other scenario modes and teardown. The prototype models only the sample await. It gives no bound during sleep, other work or host stalls.

The [guard](../tools/offline/lib/guard.js) uses synchronous process execution. Its own latency can delay receipt callbacks. Bot relaunch also opens and stats the log synchronously in startBot. Measure those spans before considering moving work off the runner thread. The [filesystem probe](../tools/offline/lib/fs-canary.js) creates its temporary directory synchronously before its timed phases in a separate worker. Its gap cannot establish runner blockage.

For a future diagnostic, buffer bounded monotonic timestamps in memory for sleep request and wake, each command send and settlement, sample completion, supervisor tick, guard due/start/end and an independent event-loop heartbeat. Flush after play. Report start spacing and lateness separately from call duration, flag missing coverage as unknown and retain the existing gameplay timestamps. A missed heartbeat still cannot distinguish descheduling from synchronous work. A hard requirement to act during a frozen runner would need independently scheduled supervision and a tested fail-closed stop path. This experiment gives no basis for extending runs.

## Reading the play diagnostic

Fresh paired-canary dev iron baselines that qualify for guardChecks now include playTiming in the existing result.json after play, including on a periodic abort or exception. Run the synthetic tests with `node --test --test-concurrency=1 test/offline.guard-cadence.test.js test/offline.play-timing.test.js`. The production heartbeat only records times. The guard timer proposal above remains test-only.

Version 1 uses integer monotonic milliseconds relative to initialization at the periodic guard anchor. Gameplay still uses the original wall clock. The diagnostic covers the play loop only.

- sleeps holds [request, requested duration, wake]. ticks holds [start, end] for supervisor.tick, including any synchronous relaunch work.
- samples records startMs and endMs around sampleOnce. Each commands pair spans invocation through observed settlement, including rejection. Positions in the array follow position, inventory, health, food, daytime and deaths. A missing position can end the sample early. These times include callback delay and cannot isolate server or network latency.
- guards records startMs, endMs and elapsedMs around the measured check. spacingMs uses consecutive starts. The first spacing is unknown. dueMs is the previous start (initially zero) plus 30,001 for the strict comparison. Signed latenessMs is start minus nominal due. Wall-clock adjustments and rounding may affect the comparison. guardChecks remains the source for classification and internal phases.
- beats records callbacks requested one second after the preceding callback. maxHeartbeatGapMs includes the intervals from initialization and through endMs, since an overdue callback may never run before teardown. The synthetic pending reply gives a maximum of 1,300 ms and the blocked loop gives 113,728 ms. A gap shows lack of callback service and cannot identify the cause or distinguish descheduling from synchronous work.

A one-hour run at three seconds per sample needs 1,200 rows. Each stream retains its first 1,280 entries except beats (4,096) and guards (256), with at most six command pairs per sample. Truncation sets truncated and makes the maximum unknown, as does an empty heartbeat stream. Missing fields, absent coverage and null values are unknown. After truncation, guardChecks can contain a different interval because it keeps the latest checks. No timing evidence here diagnoses the historical host or justifies longer runs.
