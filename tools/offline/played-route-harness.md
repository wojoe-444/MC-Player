# Synthetic played-route evidence harness

Run the development controls from the repository root with Node 22.

```sh
node --test --test-concurrency=1 test/offline.played-route-harness.test.js test/offline.played-route-pair.test.js
```

The adapter accepts no checkpoint or output path. It makes a disposable synthetic campaign row using the same fixture as the played-route pair tests. The save contains JSON stand-ins for world and inventory data. No study, server, pathfinder, model call or real save is involved. Cleanup uses the Node test context.

## Reproduce a group

In a Node test, use the following from the test directory.

```js
const { prepare } = require('../tools/offline/lib/played-route-harness')
const h = await prepare(t, { salt: 'fixture-7', scenario: 'walk' })
const { manifestHash, reports } = await h.run()
console.log(JSON.stringify({ manifest: h.manifest, manifestHash, reports }))
```

Each preparation creates contrast-retained, contrast-reset, placebo-retained and placebo-reset. Only contrast-reset loses the canonical network. Both pairs undergo the played-route audit before movement and on collection. Source fingerprints, hashes, empty directories, ordinary state, world and inventory must still agree. A drift or unsafe path rejects the operation. Use a private, quiescent temp directory.

The evaluator freezes each actual starting network's salted segment and obstacle fingerprints before the first decision. An absent file has an empty baseline. The group shares a fresh random salt by default. A fixed synthetic salt reproduces the canonical SHA-256 manifest hash for identical inputs. The manifest binds the scenario, mode, probe, source, channel, salt digest and each arm's state, world, network and baseline. Paths and random writer sessions stay out of it. Each complete report also carries the exact trace SHA-256, which varies with session IDs. The manifest and reports are returned in memory. The four JSONL files live under a sibling evidence directory until test cleanup.

## Interpreting results

Two failed plain approaches exercise production prefer, planning and following over detached stores. The synthetic navigator accepts waypoints in walk, fails them in stuck, and receives no call after a pre-movement abort in abort. In restart the reset process learns the synthetic journey before a second writer opens over the in-memory snapshot. The second header can include that journey. Only the frozen arm start establishes retention.

- Complete reports count opportunities, reads, plans (considered), changed choices (altered), any navigation dispatch (dispatched) and arrival (arrived). Counts are per episode. Only dispatch on a starting leg earns retainedUsed. A final plain approach alone earns none. retainedArrived also requires successful arrival. learnedInArmUsed is separate.
- An absent or empty file is unavailable. Missing sessions, malformed or changed bytes, inconsistent baselines, writer loss and decision mismatches are incomplete. Neither status has result counts. Call h.collect() to recheck after the single run. The evaluator keeps independent session, decision, navigation and emitted-byte receipts in memory. A file alone cannot establish completeness.
- These controls demonstrate route use under a fixed probe. They establish no survival effect or real-world navigation success.

## Launch boundary

h.environment('contrast-retained') and the other three keys provide only BOT_ROUTES, BOT_ROUTE_EVIDENCE, BOT_ROUTE_EVIDENCE_FILE and BOT_ROUTE_EVIDENCE_SALT. The adapter never mutates process.env. Each sink is exclusively created and checked for links and replacement. No manifest, baseline, score or previous trace is supplied to the player. The synthetic driver supplies an offline world ID and a dummy bench port solely for the writer gate.

A future offline launcher would need its own verified world and port, disposable launch copies, isolated output handles and independent session completion receipts. This module does not launch a process or accept external traces as completed runs. Keep the study, detour and judges separate.
