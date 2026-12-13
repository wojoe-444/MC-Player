# Guided route field protocol

Preregistered 2026-12-12, before field execution. This is a development check of one learned travel network on one disposable course. It has no campaign input, scoring hook, scheduler entry, study ledger or paid service. No field result is claimed here.

## Entry and prerequisites

Run from the repository root. The dry run stages commands against a stub and prints the fixed plan. It needs no server, bed lock, process scan or game dependencies.

```sh
node tools/offline/route-field.js --dry-run
node --test --test-concurrency=1 test/offline.route-field.test.js test/offline.detour.test.js
```

The synthetic tests need the repository dependencies, including vec3 and mineflayer-pathfinder. A future authorized field run requires a clean committed checkout, Git and tar, Node 22, the prepared offline 1.21.6 bed with Java 21, server jar and bundler cache, and local node_modules or NODE_PATH pointing to one compatible node_modules directory. Keep the machine idle and the live game closed. The only field invocation is `node tools/offline/route-field.js --run-development`. The CLI rejects missing or extra arguments.

Use the normal offline bed. The driver holds its exclusive lock across all sessions, checks preflight before training and each launch, uses loopback ports 25630 and 25631 and keeps the standard process monitor, interruption handlers, deadlines, shutdown verification and dependency-link removal. It creates a new route-field-* workspace and offline world ID. It never resumes a previous run. Local artifacts include raw positions, identities, code, world copies and state. Keep these private. Aborts leave available diagnostics in that workspace. An absent complete.json always means incomplete.

## Fixed design and decision rule

1. Freeze HEAD and record dependencies. Use route-pocket-v1, flat peaceful seed 453001, the same bot random seed, Ozo profile and offline solo UUID. Train once. Require a failed ordinary A-to-B attempt with one recorded obstacle hit, then the six surveyed goals and their reverse back to A, observed around the west wall. Require round-trip verification and a clean server save. Training has a 380-second movement budget.
2. Use that stopped save as the sole source. Check level identity, solo playerdata, position at A, eight bread, travel identity, learned geometry and obstacles. Compare world and whole state tree hashes including empty directories. Preserve every operational file. Omit exactly the world/player travel-network.json in contrast-reset. Check source content and timestamps between arms.
3. Run contrast-retained, contrast-reset, placebo-a, placebo-b in that order. Both placebo copies keep the complete trained state. Every probe starts a new process from the same save with the same build, inventory and server position. No teleport, gifts, course edits, retry, survey, injected obstacle, direct route selection or forced follower call. Each receives one probe to B. Navigator and Reach can ask production prefer after a plain failure with BOT_ROUTES=on. The walker cancels handback before terrain escalation. A plain success gives no opportunity.
4. Require one session and one complete decision per probe. Compute salted fingerprints from each installed network before launch. Bind the writer session and loss counters to the independent start, exact command sequence, trace and evidence bytes. Check all dispatches, settlements, obstacle provenance and ordered verified leg fingerprints against the trained geometry. Require RCON observations throughout, gaps at most three seconds, and final position within the existing two-block horizontal and quarter-block vertical tolerance. Each probe has 480 seconds. The entire invocation has 2400 seconds.
5. Accept only if all three intact arms show the second hit, dispatch the learned vertices in order, pass the west opening during traversal and arrive via verified-route with server confirmation. Reset must show a first hit, not-recurring, no remembered dispatch and no arrival. Both placebo arms must reproduce the same route and arrival. Report time and sampled distance descriptively. Any other outcome, missing data, extra session, changed source, contamination, guard failure or interruption stops the attempt without a positive finding. No substitution or reroll.

The contrast changes obstacle history and route geometry together. It cannot isolate their individual effects. The same-state placebo checks repeatability on this course. Fixed order, shared training, guided exploration, runtime variation and cancellation before digging limit inference. These four probes cannot establish autonomous discovery, general performance gains or study effects.
