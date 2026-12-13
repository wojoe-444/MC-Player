# Dev iron timing preregistration for 387c632

13 December 2026 UTC. Pin clean main 387c6324e893bcc4f3ce055a71e7b60aab286fd3 (#655) for runner and bot. Only this document may differ. At 09:15 the ordinary two-hourly task had last fired at 08:19:05 and next fires at 10:19. Require at least 30 minutes free before launch including setup and cleanup. Wait only for a verified scheduled owner (launcher, purpose, command, PID and creation), at most until 10:46 from 09:16. Otherwise skip on conflict. Require free ports, closed game, normal live and resource checks, exclusive bed lock, loopback and verified cleanup.

Use the [revisit environment](OFFLINE-IRON-REVISIT-PROTOCOL.md) verbatim, missions/search/revisit on and retry shadow, native randomness. One fresh uncached kept flat dev-01 seed 1082. Checked scenario minutes 15, scale 1, 900 seconds. No retry, overrides, schedule or user process changes, live or held-out work, paid calls, deployment, publication or hour.

~~~
node tools/offline/bed.js baseline --commit 387c6324e893bcc4f3ce055a71e7b60aab286fd3 --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --scale 1 --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES --host-canary --fs-canary
~~~

Timing is primary. Require periodic checks throughout, first with Java and bot active, all clear, maximum strictly under 20 seconds and complete ordered start/processes/connections markers within elapsed time. Check cadence, launch delays, gaps, single correct commits.jsonl revision, startup and first callback, relaunches, lighting and [both canaries](OFFLINE-IRON-BASELINE-CANARIES.md). Use partial reader only after recorded abort. Match each gameplay stall over 1.5 seconds to a timed callback or synchronous phase covering the delay. Separate nested intervals, never sum them or infer blockage from async latency. Unexplained stalls, timeout or missing evidence mean inconclusive and no go for an hour. No performance attribution.

Poll new saved state every two seconds. Separate scenario from 16 new ingots within one mission, reconcile loaded home returns, checked raw loss and equal ingot gain with saved increases. Report boundary evidence, first blockers, preparation and ladder shortages, route and revisit, consumption, safety and gaps. Keep raw evidence private.
