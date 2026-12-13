# Dev-01 iron expedition on b26803f, 2026-12-13 UTC

**The only mission failed at 0/16. The scenario was aborted and unjudged.** The normal live guard could not read the process list. It stopped the only attempt with 1,337 play seconds recorded against 3,600 requested. This does not confirm live activity. No reroll. The first mission blocker was returning to home level during preparation, before a shaft existed. There is no measured test of the surface drift correction here.

## Checked deliveries

Root iron-expedition-mxli3igj, episode ep-mxli3igl-m, started at 07:06:53.875. Its only observed shipment state was prepare with baseline, cargo and delivered all zero. History closed it at 07:09:03.387 with value zero after three consecutive failures. It charged 58.907 seconds over three runs with one interrupt, one displacement and one hold. No loaded return, delivery stage, checked home smelt with matching raw loss and ingot gain, counter increase, later conversion or second root appears in retained evidence.

The runner announced play at 07:01:57 (stdout received at 07:01:57.868). Use the latest retained observation at or before each boundary and carry the closed root forward only within observed play. The [previous hour](OFFLINE-IRON-3205B74-HOUR.md) passed the scenario but failed its mission at 11/16.

| Play minutes | Checked in this run | Evidence | Previous checked |
| ---: | ---: | --- | ---: |
| 15 | 0 | 07:16:55.822 read, missions saved 07:12:38.472, failed, cached bottom Y63 | 6 |
| 30 | unavailable | aborted before boundary | 11 |
| 45 | unavailable | aborted before boundary | 11 |
| 60 | unavailable | aborted before boundary | 11 |

No server sample file survived the abort. At 07:16:50.176 the client summary showed (8,63,5), HP and food 20, 23 ladders and neither raw iron nor ingots. This is supplementary client evidence only.

## Route and search

The first three iron starts were at (-3,59,5) after shelter work, five blocks below home (3,64,3). Preparation requires grounded arrival within eight blocks, at least Y63 and off a ladder. The walk toward home disallows digging and escalation. At 07:06:54.878 and 07:08:46.903 the journal reports "no path back to home level". The third start at 07:09:02.682 preceded a failed goto, a no-effect shadow retry record and root closure. Its iron failure with the same reason was logged three milliseconds after closure without an episode ID. No evidence establishes the exact obstacle or a retry-enforced delay.

Only later did a shaft appear at (8,64,3), east backing. The registry ended at Y63 with "could not dig y62" at 07:15:20.059. The ledger shows ladder placement at Y63 at 07:15:23.516. Ten iron starts overall have five recorded iron outcomes, all failures. The last three starts were beside the column at (8,63,4). Starts alone cannot count as shaft entries.

Zero recorded expedition entry attempts or failed rides, versus five failed surface rides previously. Neither saved observations nor final state contain ironAccess, ordinary branch or revisit records. No verified descent, branch steps, distinct views, ore sightings, ledger iron digs, pickups, charged revisits, landings, prefix walks, new cuts or loaded crossings were observed. There is no denominator for entry success. Interrupted actions can escape persistence. The previous run reached Y32 during its mission, with 18 ordinary branches and two revisits. This partial run stopped far earlier in the route. The [ladder change](OFFLINE-IRON-446-SURFACE-DRIFT.md), navigation, planning and other concurrent changes, different play trajectories and interruptions preclude causal attribution, a one-hour yield comparison or reliability claims.

## Flags, stalls and gaps

The abort path writes empty checks and zero flag weight before normal scoring and sample export. Applying the pinned scorer separately to the eight retained client flags gives **18 weighted points** (five high, three medium), already above the earlier full hour's six. One surface alert covered 32 filler placements. Five repeated path failures flagged overlapping windows. One jumping alert reported 26 jumps over 3.2 blocks and one harvest alert reported digging with an unsuitable item. Two log-only torch-spacing violations, no gate blocks. Empty saved death log and no recorded death or pillar alert. Server deaths, minimum HP, standing pillars, still and free-still seconds cannot be verified.

Eight child starts, seven exits and seven unrequested automatic child restarts, no supervisor restart. Client lag recorded 48 stalls up to 99.202 seconds. The largest gap between journal outcomes was 92.485 seconds. The last journal event was at 07:22:38.963. The restart causes and server lag are unresolved. The independent two-second timer retained 62 change or periodic rows (88,464 bytes) from 07:00:48.552 through 07:25:19.285. Initial reads lacked saved files on 29 polls. The final counter reached 490 with a maximum poll gap of 54.126 seconds. Brief states could be missed.

## Reproduction and cleanup

Followed the [preregistration](OFFLINE-IRON-B26803F-PROTOCOL.md) at 6ab72b0 and [exact invocation](OFFLINE-IRON-REVISIT-PROTOCOL.md) with bot and harness pinned to b26803f3cc46b73efc5e10b8d0b63b212f9254e4. Clean checkout differing only by the protocol document. One fresh kept scale-4 iron-shaft-round-trip on flat dev-01 seed 1082. Missions, iron search and revisit enabled, retry shadow, native randomness. Ozo b7b67a868b2a, bed f74b186b5b, matching condition 8b4030f4b062819e, run key a87df8323c53736f.

At 05:30 UTC there was less than an hour free. Verified the 06:19 scheduled command and lock owner PID 30160 created 06:19:01. Observed release at 07:00:02, next trigger 08:19. Started at 07:00:08 with ordinary lock and resource and closed-client preflight. Both ports 25630 and 25631 listened only on 127.0.0.1. Standard 30-second live guard reported abort at 07:24:49. Baseline exited 2 at 07:25:07 without a baseline report. Observer exited 0. Lock free, no remaining listeners or identified run processes, next trigger unchanged. No overrides, schedule edits, tuning, live or held-out data, paid calls or deployment.

Private local run ID iron-shaft-round-trip-20261213-070012. Evidence includes manifest.json, result.json, hour-observations.jsonl, the isolated registry and ledger, mission and autopilot state, gate log, journal, runlog and client telemetry. No raw artifacts committed.
