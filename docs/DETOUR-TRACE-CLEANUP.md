# Detour trace cleanup

After the walker closes and timing flushes, the session allows up to
10 seconds for the entire remaining trace queue to drain. This cleanup
allowance starts once, independent of the number of queued lines. The
existing session and development deadlines and process guards stay armed.
Successful delivery still precedes verification. Failed play still drains
accepted events within the same allowance.

On timeout the writer rejects close with an incomplete-evidence error and
prevents any further queued append from starting. The session aborts,
reaps its children and skips verification. When play also failed, the
error includes both failures. This lets the caller unwind its lock scope.
Discard the trace from a timed-out session even if it later looks complete.

The bound covers waiting on a promise while the Node event loop runs.
It cannot cancel an OS write already in progress. That write can still
change the file or keep the process alive. A late rejection is consumed
without triggering another abort. A suspended process, blocked event loop,
stalled synchronous filesystem operation or stuck child teardown can still
delay cleanup.

## Synthetic verification

The training fixture runs the production session and play loop against
in-process walker and server doubles. It holds the first append through
the first survey acknowledgement, checks the full outbound and return
acknowledgement sequence and compares every serialized event at verification.
Independent clocks drive the production proximity timing audit. It accepts
a 2.9 s gap and rejects a 3.1 s gap or a 200 ms wall-clock jump at capture.

Separate cases leave the append unresolved through successful and failed
play with a 20 ms drain bound. Writer tests settle the active append both
ways after timeout and check that no successor starts.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/offline.experience-route.test.js test/offline.sample-timing.test.js
```
