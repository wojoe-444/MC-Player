# Board two-process test: diagnosis (2026-12-12)

`docs/COAL-FIELD-DIAGNOSTIC-REPORT.md` (commit 198ac20) says the serial
precheck passed 38 of 39 tests and that the two-process test in
`test/board.module.test.js` failed. The output filter dropped the assertion
text, so nobody knows which assertion failed. This note covers a bounded,
synthetic investigation. It used no field reroll, no live bots and no paid
calls.

## What was checked

| Suspect | How | Result |
|---|---|---|
| Natural flake | The precheck command from `docs/COAL-FIELD.md`, 6 serial runs, full output kept. Then `board.module.test.js` alone, 3 runs before the fix and 6 after. | The board tests passed every time. The coal-field tests in the same command could not load here: this worktree has no `node_modules`, so `vec3` is missing. |
| PID reuse at restart | 60 restarted pairs of `node` children on this machine; then a controlled interleaving in which the restart reports its predecessor's PID (`reusePid` in the test worker). | No natural reuse in 60 pairs. Forced reuse **reproduces the failure shape exactly**: `hellos` is 1, not 2, and `pids` has one entry, while `summarize().ok` stays true and every call returns ok. |
| Writer lock (O_EXCL `board.lock`) | Read `acquire` and `release` for races between the two writers, dead-owner recovery and EPERM on Windows while a file is pending delete. | No race found that loses or reorders a record. Appends happen only under the lock, and the journal is re-read under that lock. If an owner is wrongly judged dead, a token re-check under `.recovery` catches it. |
| Both restart views around the hold | `o2`'s view (no lock) runs concurrently with `s2`'s view, hold and view. | The reader replays complete lines only and ignores a torn tail. The hold adds no record, so either order gives the same three ids. |
| Lost records / silent hello | Read `index.js`. | A hello that failed (for example `locked` after 8 s) was only logged, and the worker threw logs away. The test then saw `hellos` 1 with no reason. Diagnostics now carry these logs (below). |

## Cause and fix

`brain/board/index.js` sent each hello with the retry key
`hello-${process.pid}`. Retry keys are per writer, and a second event with
the same key and payload counts as a retry. The board answers it ok and
writes nothing. When the OS gives a restarted bot its predecessor's PID,
the restart's hello disappears without any error. The test asserted
`hellos === 2` and `pids.length === 2`, and both assertions fail.

The fix makes the key `hello-<pid>-<nonce>`. The nonce is created once
when the module first loads and retained across hot reloads, so:

- a new process always says hello, even with a reused PID;
- registering again in the same process (a reconnect) reuses the key, so
  that process still says hello only once
  (`tools/offline/lib/coal-verdict.js` relies on `hellos === 1` for client
  continuity).

## Test changes

- New regression test, *"a restart that the OS gives the pid of the process
  before it ..."*. It fails on the old code (`expected 2, actual 1`) and
  passes with the fix. It also checks that a process registering twice
  says hello once.
- The two-process test now requires every process to log a successful
  hello. It compares each writer's recorded PIDs with the exact set of
  distinct PIDs its two processes reported. The old check was
  `length === 2` plus inclusion of one PID per writer, which assumed the OS never
  reuses a PID. The new check is at least as strict when the PIDs differ.
  `hellos === 2` still proves that there were two processes.
- Every assertion message now carries the board summary and each worker's
  full answer, including the module's logs. A filtered precheck that shows
  only the message still shows the reason.

## Residual uncertainty

- **Not proven:** that PID reuse caused the failure in the field. That raw
  output is gone. PID reuse is the only mechanism found that yields this
  test's failure with every call returning ok. Machine-wide process churn
  makes it more plausible during a field campaign. A process crash, a
  spawn failure or a lock timeout would most likely have produced a
  different message (`bot exited ...`, or a failed `results.every(ok)`
  with JSON). None of these can be excluded, because the message was
  filtered away.
- **Not run here:** `test/board.teaching.test.js` and the coal-field tests
  (no `vec3` in this worktree). `test/board.test.js` and
  `test/offline.board.test.js` pass.
- **Same assumption elsewhere:** lock-owner liveness (`store.js`,
  `defaultAlive`) also identifies a process by its PID. If an owner died
  holding the lock and its PID now belongs to a live process, the lock
  counts as held, and writes wait 8 s and then fail `locked`. That only
  delays writes; it does not lose or corrupt data. It was not changed,
  because nothing here showed it happening.

## Lesson that transfers (not Minecraft-specific)

**A PID is not a process identity.** If a key deduplicates per process
("say hello once", retry keys, lock ownership), make it from the PID plus a
nonce created at startup. Otherwise a restart can look like a retry and
vanish silently, and a counter that proves "it restarted" reads low. Also,
**keep the failure detail inside the assertion message**. A loop that
filters test output to save space must keep the lines after `not ok`, or
the one failure that matters cannot be diagnosed later.
