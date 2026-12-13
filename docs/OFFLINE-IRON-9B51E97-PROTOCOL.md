# Dev-01 iron hour preregistration, 13 December 2026 UTC

Pin bot and harness to clean main 9b51e9705ef46450b88477c6f0ecb6b2791b8fe8 (#637). Only this document may differ before play. Test whether the integrated build including #634 gets past underground preparation and reaches shaft entry and delivery. Compare descriptively with the [aborted preparation failure](OFFLINE-IRON-B26803F-ABORT.md) and [previous full hour](OFFLINE-IRON-3205B74-HOUR.md). One stochastic development attempt cannot isolate an optimization or establish reliability.

## Window and gates

At 08:01:42 the next ordinary two-hourly slot was 08:19. Leave it clear. Wait from 08:02:30 until 09:32:30 at most for scheduled clearance. Check task triggers, launcher, bed lock purpose, owner PID, creation and scheduled command. Require release with at least 70 minutes before the next trigger (60 play plus 10 for setup and cleanup), free ports, closed game, healthy resources and normal exclusive lock and preflight. Yield on other conflicts, skip without a qualifying window. Loopback only, normal periodic guard, verify shutdown, ports and lock. No overrides, rerolls, tuning, schedule or user process changes, live or held-out data, paid calls, deployment or publication.

## Single fresh uncached kept run

Use the [revisit environment](OFFLINE-IRON-REVISIT-PROTOCOL.md) verbatim with missions, iron search and revisit on and retry shadow. Add both [diagnostics](OFFLINE-IRON-BASELINE-CANARIES.md).

~~~powershell
$sha = '9b51e9705ef46450b88477c6f0ecb6b2791b8fe8'
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world dev-01 --repeat 1 --fresh --keep --scale 4 --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES --host-canary --fs-canary
~~~

Score unchanged scenario separately from 16 new ingots within one mission root. Poll only new saved state every two seconds, retaining changes and periodic reads. At runner minutes 15/30/45/60 use latest observation and server sample at or before each boundary. Match loaded returns and delivery increases to checked home smelts with equal raw loss and ingot gain. Carry verified totals after closure, separate later conversions and mark missing evidence. Report first blocker, entry attempts and failures, route, branch and revisit work, novelty, sightings, pickups, charged time, deaths, pillars, flags, stalls, relaunches and gaps. Separate registration, start and first callback from gameplay. Compare host and filesystem coverage and signals with the pinned reader, using --partial-abort only for recorded aborts. Keep uncovered intervals unknown and raw evidence private.
