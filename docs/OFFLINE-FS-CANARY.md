# Offline filesystem latency diagnostic

For the guarded dev iron baseline and read-only analysis of aborted runs,
see [iron baseline timing diagnostics](OFFLINE-IRON-BASELINE-CANARIES.md).

For a future authorized ordinary offline campaign segment, append both
`--host-canary --fs-canary` to the existing campaign run command. Both are off by
default. The filesystem flag alone does nothing. The probe requires a fresh run
directory, a started host worker and normal world guards. Field, wood probe,
project trial and custom guard runs are excluded. Neither scores nor guard
intervals use this evidence.

After the run, compare saved files read-only with
`node tools/offline/fs-latency.js <run-directory>`. Only the two canary JSONL
files and result.json are read. Keep those files private. Output uses zero-based
client indices in clientLag key order and epoch milliseconds. Compare windows
across clients by their start (at minus ms) and end (at). Several rows may
describe the same incident. Startup rows and durations below 1 s are skipped.
A stall detector can report late, so prefer callback end times for close matches.

## What the worker measures

The existing host worker still wakes every second and writes through a held
handle. A separate unreferenced worker creates a private temporary directory
under the run directory on the same volume each tick. It times exclusive create,
a six-byte write, close, rename, stat and unlink with a monotonic clock.
It removes only its own file and empty directory. It opens fs-canary.jsonl
exclusively once, recording only sequence, wall times, start-to-start gap,
monotonic timer wait and phase durations in ms. The next one-second wait begins
after cleanup. A slow operation therefore lengthens the **next** gap. No catch-up
bursts or per-tick messages. The cap is 86,400 samples. Orderly stop, including
runner abort, requests cleanup and waits up to one second. A blocked OS call
cannot be cancelled safely. Forced exit can leave scratch or incomplete output.
The final count marks clean completion, including at the cap.

## Reading the comparison

Each client window includes maximum overlapping gaps, whether the host exceeded
1,100 ms with its overdue interval overlapping the window, and maximum probe
timer lateness beyond the requested second. Slow phases (at least 100 ms) must
actually overlap the client window. Their approximate endDeltaMs is phase end
minus client end. Near-zero values indicate a shared release time to investigate.

- `filesystem` means a slow phase overlapped while neither timer was over 100 ms late.
- `timer` means one or both timers were late without a measured slow phase.
  Check hostLate and timerLateMs separately. The host gap also includes its log write.
- `mixed` means both signals occurred. `no-slow-sample` means neither was observed.
- `unknown` (exit 2) covers missing, torn, inconsistent or insufficient evidence,
  aborted runs, truncated client capture, missing bracketing ticks, or over 100 ms
  of unexplained setup, log or cleanup time in a relevant probe interval.
  A missing host tail beyond the last covered window cannot be detected because
  that existing format has no footer.

These are exploratory thresholds. Timed calls include thread descheduling and
runtime pauses. The workers run outside the clients, sampling only one directory
and volume. They can miss intermittent or path-specific stalls and add I/O
themselves. No flush or durability guarantee is tested. Wall-clock changes can
invalidate alignment. Coincidence cannot establish an OS cause, prove a client
was blocked in the same call, or rule out other gameplay delays.
