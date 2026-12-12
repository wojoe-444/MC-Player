# Local development experiment queue

Opt-in, foreground only. Nothing installs or schedules this command. Real execution stays serial. The two-lane harness is for synthetic qualification only. No real-server throughput or tick measurements have been made.

## Operating procedure

Only use after approval for the exact development jobs, on the normal Windows host, outside scheduled windows, with the game and live bots closed. Use a trusted checkout and reviewed bot commits. The queue runs code with local user privileges. The flag records operator intent at invocation and is no sandbox. Use the existing setup and installed dependencies. Set MC_OFFLINE_MODULES and optionally MC_OFFLINE_VENDOR_MODULES to the borrowed module directories for a worktree. NODE_PATH alone does not set the bot junction target.

Future example in PowerShell, from the repo root, after approval

```powershell
$sha = git rev-parse HEAD
node tools/offline/experiments.js add $sha pit-escape dev-01
node tools/offline/experiments.js list
node tools/offline/experiments.js drain --approved-dev
```

- Add accepts a full lowercase commit SHA, a scenario from the standard five and one generated dev world. It stores intent only. No arbitrary commands, campaign, folder, acceptance, comparison, scale or guard overrides. The bot is Ozo with native randomness. The active checkout supplies the evaluator. Keep it fixed.
- Review the FIFO before draining. Maximum 64 pending. Default one job, optional final count 1 to 8. The drain takes a snapshot and exits on contention, suspension or execution error (exit 2). A finished bot failure is a measurement. Inspect outcome and result.json for validity. No retries or polling daemon.
- Use the same command with pause to persist a stop request, list to inspect jobs and resume to remove the pause. Resume starts nothing. Ctrl+C requests a stop for this invocation. Suspension during play is cooperative at the runner's roughly 30-second guard, plus probe latency. Setup, join, synchronous probes and cleanup can delay it. There is no hard queue timeout. The existing server watchdog and scenario time limits still apply.
- The queue lives under ~/.mc-player-offline/experiments. Custom bed roots are refused. Each job gets a unique lane-N/run-* directory with its own archive, bundler, server, world, bot state, logs and runs/<runId>/result.json. The jar and borrowed dependencies are shared inputs. Fresh manifests and results stay local. No suite, run-cache, verdict, request or acceptance records are written. Cold extraction and bundling cost time and disk. History and artifacts are retained.

## Contention and recovery

The scheduled command attempts the same store.lock on the default root and skips if busy. The queue releases it after each batch and never holds it while waiting for work. A scheduled invocation can still miss its turn. There is no fairness guarantee. Leave room for the entire drain including setup and shutdown before the next scheduled window. No changes to task cadence, registry, scheduled code, runner, scoring or cache keys.

A drain owner lock serializes dispatch. Each lane also takes its own bed lock. The existing campaign-lock protocol only reclaims demonstrably dead local owners. State changes use a separate short lock, a flushed unique temporary file and same-directory rename. This covers process crashes, without a guarantee against power loss or disk corruption. Unreadable state or unknown lock ownership requires investigation. Never delete locks or registry entries to force a run.

An interrupted drain can leave running records and children. Pause first. A subsequent approved drain under pause marks orphaned running records interrupted before any admission. Check recorded paths, logs, result, port ownership and process command lines. Wait for cleanup and verify that no children remain. Never kill by a saved PID. After inspection, ack ID marks one interrupted job abandoned. Review an interrupted job before re-adding it. Failed and aborted jobs also stay terminal. Pending jobs survive. Stop and investigate unexplained processes, malformed locks or incomplete cleanup. The queue cannot contain or reap an orphaned process tree after a hard crash.

Admission requires at least 3 logical CPUs for one lane or 5 for two, 3000 MiB free RAM per lane and at least 5000 MiB free disk per lane (higher guard settings honored). Unknown capacity blocks. These are conservative headroom checks, not quotas or CPU-load measurements. The runner uses a 1 GiB Java heap, two active processors and a separate bot. The queue checks resources again during play, latches guard failures across the batch and checks for prior experiment processes. It keeps the existing client and connected-bot rules. Process visibility and port probes are point-in-time observations.

## Second lane boundary and synthetic checks

The shared tools/bench/lib/server.js checks mc-trial-servers.json in the OS temporary directory across tools. Another active trial server in a different directory is refused. Different roots and free ports alone cannot establish permission or isolation. No force, alternate registry, alternate temporary directory or lock bypass. A future real second lane requires separately approved cross-tool registry coordination, crash containment and field qualification. There is no production width switch.

Run node --test test/offline.experiment-queue.test.js with the repository dependencies available. Temporary roots, injected process/resource/port probes and concurrent Node children exercise distinct files, PIDs and port assignments (25630/31 and 25632/33), contention from another process, guard abort, cleanup and abrupt owner exit. No sockets, real registry, Java, game or bot are needed. Port collisions are simulated. These tests cannot validate real port binding or tick performance.

## Future field validation and rollback

1. Confirm the intended development jobs. Record checkout and bot SHAs, dependency and jar hashes, machine, power mode, guard thresholds and next scheduled window. Use matched dev-only jobs, native durations, same scenarios and worlds. Keep all live activity closed. Compare manual fresh serial runs with queued serial runs in alternating order over at least three matched blocks. Count cold starts separately. Reserve any dual comparison until the registry constraint is resolved.
2. Record wall time from dispatch through cleanup, queue delay, staging and play durations, completed valid runs per elapsed hour, aborted/invalid runs and reasons. Include failed attempts in elapsed time. Sample host CPU, available RAM, free disk and per-process memory every 10 seconds. Check server logs for overload warnings and skipped ticks. In a separately approved instrumented trial collect server tick durations from a local profiler consistently across arms, report median and p95 milliseconds per tick and fraction over 50 ms. Log warnings alone cannot establish healthy tick latency.
3. Stop on client activity, unknown ownership, port collision, resource floor breach, sustained overload, missed scheduled work or residual children. Proposed promotion criteria are higher valid throughput across matched blocks, no additional infrastructure failures or missed schedules, and p95 tick time below 50 ms with no more than 10% regression. Missing tick data leaves qualification open.
4. Roll back by pausing, waiting for orderly cleanup, verifying ports/processes and lock release, then discontinuing drains. Existing manual and scheduled paths remain available. Preserve evidence. Before reclaiming disk inspect only terminal job directories and detach any borrowed module junctions with the existing code.removeTree helper on the bot folder. Never recursively remove an unverified tree or a shared dependency target.
