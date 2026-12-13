# Detour trace delivery

## Synthetic reproduction

On `3ceb30f`, I wrapped `fs.appendFileSync` in the synthetic detour IPC test
and blocked only the second sample append with a 220 ms `Atomics.wait`.
Relative to the first sample's wall origin, sample two showed 223 ms of
apparent drift. Sample three reported 223.015 ms before sleep. The old code
read elapsed time before appending and wall time afterward.

This demonstrates a mechanism. The historical north-narrow records cannot
distinguish slow I/O from suspension or other delays between reads. The
attempt remains invalid, including its three independent coverage gaps.

## Delivery and readers

Detour training and probes now read elapsed and wall time together for
both loop and terminal samples. Each event is serialized at capture and
queued in order for asynchronous filesystem-pool appends. The sampler
does no trace file I/O. Serialization and the separate probe command log
still run on the sampling thread. No dedicated worker needs termination.

The queue allows 2,048 outstanding lines and 8 MiB of UTF-8 payload,
including the single active append. Overflow fails the session and drains
the accepted prefix. A write error aborts the session and prevents later
lines from following a potentially partial record. Cleanup waits for walker
close, flushes timing and drains trace delivery before verification, even
on failed play. A process crash can lose queued records. This is no
guarantee of crash durability.

In-play detour checks use the in-memory trace. The field recorder's ready
and finish callbacks read `route.jsonl`. Training verification and probe
collection read `trace.jsonl` after the session returns. Proximity timing
uses the returned trace and the flushed timing file. The timing report
reader is retrospective. An external tail can lag while a session runs.

## Verification

The synthetic tests hold an append across the next position request,
compare every line at verification, exercise failed play and failed writes,
and check both queue bounds. A 3.1 s sampling-thread pause still fails
the 3 s audit. A separate wall shift still fails the 100 ms check.
No cadence, deadline, guard, scoring or interpolation changes were made.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.experience-route.test.js test/offline.sample-timing.test.js test/offline.proximity-field.test.js test/offline.route-field.test.js test/offline.detour.test.js test/offline.detour-comparison.test.js
```

## Command logging after the buffered field trial

The [first buffered probe](NORTH-NARROW-BUFFERED-REPORT.md) had one 3,602.712 ms interval. The saved timing row for sample 260 puts 0.675 ms in RCON and 3,149.099 ms between the reply and the sample stamp. This interval still included a synchronous command append. A suspension anywhere in that interval could produce the same observation.

The probe now submits commands and trace events to the same ordered queue, starting before the first staging command. Both files share the existing byte, line and cleanup bounds. The receipt still checks the command file against memory and matches all position replies against samples. A delayed command write cannot block new observations. A rejected write prevents verification. On overflow or timeout the evidence may be partial and the trial remains invalid. No historical outcome changes.
