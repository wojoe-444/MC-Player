# North-narrow proximity preregistration

Development only. This protocol specifies one future attempt and contains no field results. It uses a fresh disposable world, never an existing checkpoint, campaign, study, held-out world or live account. The older route-field and detour-series protocols retain their own acceptance rules.

## Entry

From the project root with Node 22, the following two checks use synthetic data only. Tests need the repository dependencies on the Node module path.

```sh
node tools/offline/proximity-field.js --dry-run
node --test --test-concurrency=1 test/offline.proximity-field.test.js test/offline.route-field.test.js
```

Only for a separately authorized, idle development slot, use `node tools/offline/proximity-field.js --run-development` from a clean commit with Git, tar, Java 21, local dependencies and the prepared offline 1.21.6 server. No extra arguments. The existing exclusive bed lock spans all six sessions. Preserve preflight, loopback binding, live-game process checks, interrupts, clean save and shutdown checks, dependency cleanup and deadlines. Yield on conflict or failure. Allow 2400 seconds total, 380 seconds of training movement and 480 seconds per probe. Setup and cleanup can overrun. No retries, substitutions, alternate orders or extensions.

## Exposure and fixed order

Freeze HEAD, build digest and dependencies. Use the offline solo player, Ozo, flat peaceful north-narrow, seed and bot seed 453011, west edge -172, walls at z = +/-24 and front at x = -22. Train once with the ordinary cell matcher and routes on. Require a real failed plain walk from A (-28,64,0) toward B (28,64,0), hit one without memory use, then the six guided goals printed by dry run and the reverse return to A. Require server endpoints and observed passage outside the west corner both ways, round-trip verified segments, a clean save and one prior obstacle. Failure to qualify ends the attempt.

| Order | Probe | Network | Proximity |
| --- | --- | --- | --- |
| 1 | off | trained | off |
| 2 | on | trained | on |
| 3 | contrast-reset | removed | on |
| 4 | placebo-a | trained | on |
| 5 | placebo-b | trained | on |

Start a new process and independent full world and state copy per probe from that one stopped save. Compare source file hashes, modification times, tree structure, world identity, seed, player UUID, bread (eight), learned geometry and obstacle snapshot before each probe and at finish. Require identical installed hashes and server start positions across intact copies. Reset drops only the world/player travel network, preserves the rest and must load no legs or hits. Any reset memory dispatch is contamination. The last two copies check variation under identical settings. They do not increase the primary sample size.

## Evidence and exclusions

Every probe has routes on, #596 paired diagnostics and private salted evidence. Verify effective mode at ready, exact header including matcher and cell width 12, installed baseline fingerprints, unique session, writer and save counters. Require the exact probe command log and matching raw server positions and inventory. Freeze, check nine wall points, read position and inventory, unfreeze, send one probe to B, then read positions only during play. No teleport, training, gifts, forced dispatch, digging or escalation. Shutdown retains the normal flush and stop. Recheck receipt, trace, commands, timing and evidence hashes. Keep the workspace private.

Require monotone trace times and #597 timing rows from launch through terminal sample including training. Check indices, stamps, interval splits, no drops and wall versus elapsed drift within 100 ms. Every sample gap including the first must be at most three seconds. Bound the evidence clock origin by walker attachment and ready times and check the actual hit timestamp against the episode. Timing diagnostics never excuse a gap. Preserve logs for the read-only route-field-timing.js report.

One bypass with a complete header, zero writer episodes and no follower activity is no opportunity. Record plain arrival or failure separately. Missing evidence is unknown. Otherwise require one plain failure and one episode. Recompute both pre-hit keys, counts, relation and cooling from the launch snapshot at the observed failure position. Verify the selected prior, increment, obstacle fingerprint and provenance. Record zero priors, both misses, cell-only and proximity-only priors, splits, merges, agreement and cooling. Keep per-arm receipts. Never compare fingerprints across salts.

**Only the first differing lookup within the same pre-hit history supports a counterfactual about the lookup.** Each probe permits at most one encounter. Different forks can fail at different coordinates. Neither the alternative dispatch nor later travel, cooldowns or arrivals are counterfactual observations. A merge does not establish physical obstacle identity.

## Reporting

Count actual retained use only for a dispatched vertex matched to a verified installed leg by fingerprint, ID, geometry, waypoint index, memory event and settlement. A plan or final approach alone earns none. Preserve partial dispatch and failed final steps. Require hit two, ordered successful trained vertices, observed passage around the west corner during following, traversal events and verified-route completion with server confirmation for verified arrival.

Use the final RCON sample within two horizontal blocks of B centre and vertical error below 0.25 for arrival. Report walker disagreement separately. Use the existing route-revisit score (goal event time capped at 480 seconds, every miss 480). Report on minus off score, terminal seconds and sampled horizontal distance, including adverse increases. Distinguish on-only, off-only, both and neither. Do not attribute a plain arrival to memory. Report placebo agreement on outcome, prior, pair relation and hits, vertex count and arrival categories. Disagreement limits interpretation. No result establishes general benefit or autonomous discovery.

A complete.json means all five probes were audited, including negative outcomes. Report each arm and control separately alongside totals. Count each invalid attempt once, identify contamination separately from observation loss or interruption using the recorded reason and raw logs. An absent completion file means incomplete. Retain partial receipts, provisional counts, failed stage and unstarted arms where available. Never score invalid or unobserved arms as misses, silently discard an adverse arm or promote a partial contrast.
