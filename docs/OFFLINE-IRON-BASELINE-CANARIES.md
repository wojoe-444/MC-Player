# Offline iron baseline timing diagnostics

For a future authorized offline run, use a pinned commit and both flags together.

```
node tools/offline/bed.js baseline --commit <sha> --scenarios iron-shaft-round-trip --set dev --world dev-01 --host-canary --fs-canary
```

This measures whether client stalls overlap delayed worker timers or slow local
file operations. Both workers add some I/O. A timed file call includes time
descheduled, so overlap cannot establish the cause of a stall or a guard failure.

The baseline rejects a lone flag, other scenarios, mixed lists, other sets and
acceptance permission. The ordinary lock, preflight, periodic world checks and
abort path still apply. No trial, field, custom guard or scheduled path opts in.
Campaign options retain their existing behavior. Diagnostic baselines always
run fresh, bypass run cache reads and writes, skip suite cache writes and use a
distinct bed version and run key. Completed baselines use the usual checks and
report. A guard abort still stops the suite without a baseline verdict.

## Read saved evidence locally

Keep the run directory private. The reader uses only result.json,
host-canary.jsonl and fs-canary.jsonl. Use the ordinary reader for a completed
run and the second command only for a recorded abort.

```
node tools/offline/fs-latency.js <run-directory>
node tools/offline/fs-latency.js --partial-abort <run-directory>
```

The ordinary reader returns unknown on abort. The second command always emits
`incomplete: true` and exits 2, even when every retained interval has coverage.
It produces no score. It requires an explicit aborted outcome, reason, false
pass flag and valid untruncated lag capture. For each non-startup interval of
at least one second, both workers must bracket the whole interval. Uncovered
intervals stay unknown. Missing or invalid streams, including a missing probe
completion count, make every interval unknown. No interpolation or recovery
from torn files. A clean worker footer says nothing about completion of play.

See [the filesystem canary notes](OFFLINE-FS-CANARY.md) for signal thresholds,
worker limits, cleanup and interpretation. The workers are best effort. Forced
exit or a blocked system call can leave incomplete evidence.

## Synthetic verification

```
node --test --test-concurrency=1 test/offline.fs-canary.test.js test/offline.host-canary.test.js
```

These tests use temporary files and worker threads. They do not exercise a
server, a real guard abort or a field run.
