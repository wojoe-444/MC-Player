# Settlement instrumentation validation plan

Recorded 2026-12-13T05:16:00.6223082Z for a fresh diagnostic campaign. Pin harness and both bots to 476b4e95c0062fa4175cfff29f1d6f74913db8c2. Independent one-shot validation of #619. Preserve the earlier verdict and exclude this intervention from performance comparisons.

Follow SETTLEMENT-DIAGNOSTIC-PROTOCOL.md at that revision with only the pin replaced. Review fresh legacy settlement-v1 proposal before approval. Board and negotiation enabled, seed 465, 12 minutes with host canary. One supported Smeo restart at clock start plus 240 seconds. Leave supplier automation intact. Yield on conflict, retain guards, no retries, overrides or resume. Runner fixes loopback and disables viewer and dashboard. Preflight clear, no Java or bed/live Node activity, seven other Node processes and about 40% CPU load observed.

Use every protocol decision rule including 690 seconds, deep checkpoint verification, 90% host span, maximum gap, matched launch lifetimes, restart evidence and stall classification. Also require automatic shutdown lifecycle file, complete anchored stdout, supervisor login and restart agreement, and no private strings in the sidecar. Report gameplay separately, check lock, ports and process cleanup. Keep raw data private.

## Diagnostic verdict

**Pass for the requested replacement.** The proposal matched the pinned fixture and campaign epoch, including both willing offers, permissions, positions, bags, footprint, terrain edits and private chest. The clean harness and bot manifest matched the pin. Both listeners were loopback only. The single legacy segment ended on time after 722 seconds. Deep verification passed for checkpoint 1. No guard interruption, infrastructure error or paid call occurred. The bed and campaign locks cleared, both ports were free and all recorded supervisor and client processes and the Java server were gone.

The runner created server-lifecycle.json at shutdown. It was absent during play and present before diagnostic analysis. The read-only client-loss analysis reported stdout, complete and anchored, with no coverage issues. The sidecar passed an allowlist check for its schema, run identifier, offline roster, event types and normalized reasons. No private strings or raw lines appeared. All 732 accepted worker samples together spanned 100% of play after clipping to the play interval. The largest gap was 1,016 ms. No clock reversal or truncation was observed.

| Player | Supervisor launches | Client starts | Server logins | Board hellos | Successful startup batches |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ozo | 1 | 1 | 1 | 1 | 1 |
| Smeo | 2 | 2 | 2 | 2 | 2 |

The outer supervisor records run.js processes. Each launched a distinct join.js child 36 to 40 ms later according to the supervisor logs. Each child's PID and lifetime matched exactly one ordered require, setup, register and start batch. Both client timing logs were untruncated. The replacement event linked the old and new Smeo wrappers. No automatic child, crash or planned supplier restart occurred. The only other requested restart was Smeo's.

The second shell was dispatched at +240.014 seconds from the clock message. The CLI acknowledged the request and the lifecycle recorded it at +241.4 seconds. Smeo disconnected and logged back in within the same server timestamp second, consistent with the replacement within timestamp precision. Exact downtime is unresolved. Ozo continued. The disconnect matched the first Smeo child, with a 30-second host window (maximum gap 1,016 ms) and a present client lag summary with zero overlapping rows. The remaining two disconnects were at shutdown.

### Exploratory timing

All four stalls of at least three seconds were ambiguous. The worker stayed below 1.5 seconds between samples throughout each window with one second of tolerance. There were no server overload warnings, but the peer was active in every window.

| End in play seconds | Client | Stall in ms | Largest worker gap in ms | Peer stall in ms |
| ---: | --- | ---: | ---: | ---: |
| 634.1 | Smeo | 3,728 | 1,014 | 1,841 |
| 686.8 | Smeo | 7,475 | 1,015 | 8,050 |
| 687.0 | Ozo | 8,050 | 1,015 | 7,475 |
| 712.1 | Smeo | 3,099 | 1,016 | 1,972 |

The two longest stalls overlapped. None met the shared worker delay criterion or the quiet-peer criterion for a local delay. Zero natural timeouts leave automatic recovery and the historical losses untested.

## Gameplay verdict

**Incomplete.** The unchanged judge returned settlement-awaiting-resume with pass false. Both players survived. The role split, refusals, irrigated field, station and protected chest checks passed. Ordered history, release of holds, two measured handoffs, supplier restart evidence, verified resume and two elapsed game days remained unsatisfied. Checkpoint verification alone cannot satisfy the resume check. No continuation or retry was attempted. This intervention does not enter bakery comparisons or revise the earlier result.
