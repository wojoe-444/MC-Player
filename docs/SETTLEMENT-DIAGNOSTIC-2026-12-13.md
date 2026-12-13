# Settlement diagnostic, 13 December 2026 UTC

**Diagnostic verdict — inconclusive.** The [predeclared protocol](SETTLEMENT-DIAGNOSTIC-PROTOCOL.md) treats a truncated record as inconclusive. The saved server log omitted the requested disconnect. The stock diagnostic exited successfully but did not meet the disconnect matching criterion.

**Unmodified gameplay verdict — `settlement-awaiting-resume`, `pass: false`.** This was one fresh segment with an intentional intervention. There was no resume or rescore. Exclude it from bakery performance comparisons.

## Scope and operation

The CLI and bots used clean revision `cd97b9c14adda2b2a48706e6bc85d0bb875643fb`, Java 21, the documented dependencies, legacy settlement-v1, board and negotiation, bot seed 465 and the host canary. The reviewed two-batch proposal matched the documented starts, private roles and bags, shared station and canopy footprint, water, stone backing and protected iron chest. Approval covered only that fresh development fixture.

Normal preflight and locks admitted the run. Both game and RCON listened on IPv4 loopback. Viewer and dashboard were disabled. T3 Code, Codex, Chrome, OneDrive, Steam and remote desktop services were present. Their load was not measured. No load was induced.

The harness ran uninterrupted for 722.185 seconds and stopped on time. Checkpoint 1 verified without error. Bed and campaign locks, the open segment marker, scratch world, bot folders and observed runner, server, supervisor and client processes were gone. Postflight found both ports available. No guard interruption, retry or override occurred.

## Restart and independent timing

The single supported Smeo request went out at +240.0 s. The lifecycle acknowledged replacement at +242.7 s. Ozo stayed up. The built-in supplier restart remained enabled and did not fire.

| Player | Independent launches | Recorded child starts | Automatic child | Supervisor retries | Planned | Other requested |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ozo | 1 | 1 | 0 | 0 | 0 | 0 |
| Smeo | 2 | 2 | 0 | 0 | 0 | 1 |

Both client timing logs were untruncated. Each supervisor child launch matched exactly one successful require, setup, register and start sequence by player, child PID and lifetime. The three batches accounted for all 12 phase records. Time from launch through start was 8.060 s for Ozo and 8.090 s and 6.341 s for Smeo. Neither supervisor recorded a child exit followed by automatic recovery. No unexplained launches or clock reversal appeared.

The diagnostic reader accepted 732 worker samples spanning approximately −11.9 to +725.4 s. Intersecting this range with play covered 722.185 of 722.185 s (100%). The largest gap was 1.018 s.

## Server record and diagnostic failure

Play crossed local midnight. The runner copies only the current server log at shutdown. Its saved copy began at about +635 s, after rotation, with no login anchor. The unchanged JSON diagnostic reported only the two teardown disconnects, both at −178 s with null host windows. Neither row represents the requested Smeo disconnect. Its host window and client lag summary were therefore **missing** from the diagnostic.

A separate read-only check of the rotated portion and current log together found both initial logins, Smeo disconnecting at about +242.6 s and rejoining at +243.6 s, then both players disconnecting at +721.6 s. Server timestamps resolve only to seconds. At the recovered disconnect time the independent window check found a 1.016 s maximum worker gap and an untruncated, empty client lag overlap. This corroborates the intervention but cannot supply a missing row in the original output. No natural timeout or server overload warning appeared across the two portions. Automatic recovery remains untested.

## Stalls of at least three seconds

| Player | Interval from play start (s) | Duration (s) | Largest overlapping worker gap (s) | Peer evidence |
| --- | ---: | ---: | ---: | --- |
| Ozo | 321.301–327.583 | 6.282 | 1.015 | Smeo stalled concurrently |
| Smeo | 321.240–327.614 | 6.374 | 1.015 | Ozo stalled concurrently |
| Smeo | 632.197–635.498 | 3.301 | 1.015 | Ozo reported a 2.691 s stall and a 2.893 s slow timer |

All three are **ambiguous** under the one-second tolerance. Worker gaps were short throughout, but the peer was active in each delay. None met the shared-delay gap threshold or the quiet-peer requirement for local delay.
