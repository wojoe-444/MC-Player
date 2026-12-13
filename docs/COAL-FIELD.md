# Development coal survey (#555 and #560)

## Reproduce without Minecraft

From the repository root, use the project dependencies and one test process at a time.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/bed.js coal-field --dry-run
node --test --test-concurrency=1 test/offline.coal-field.test.js test/offline.coal-field-audit.test.js test/board.module.test.js
```

The dry run prints fixture plans for review. It needs no server, campaign folder, bed lock or preflight probe. The synthetic trials use temporary directories, the production board, scheduler, teaching client, world-memory intake and field recorder. A synthetic priority-45 task offers the gap. The tests supply inventory, clock, rays, Ozo's initial observation, movement and command responses. They also alter evidence to check that the judge rejects unsupported conclusions. They do not start join.js, test Minecraft movement, measure natural idle frequency or prove that an actual campaign succeeds.

## Later guarded field use

Only after separately authorizing a Minecraft run, use an already provisioned offline bed with Java 21, the server jar and installed dependencies. The field uses the committed HEAD. For a worktree without dependencies set MC_OFFLINE_MODULES to the node_modules directory. Each command below starts its own server and two clients. Run one at a time and inspect its result before starting another.

```powershell
$env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/bed.js coal-field --run enabled
node tools/offline/bed.js coal-field --run disabled
node tools/offline/bed.js coal-field --run decline
node tools/offline/bed.js coal-field --run changed
```

Every invocation creates a unique fresh campaign on dev-01. The play window is three minutes plus normal startup, polling and checkpoint overhead. The regular bed lock, preflight, loopback offline authentication, live-world checks, campaign lock, stop requests and checkpoint guards apply. No additional flags are accepted. The command has no suite, cache, scheduled run, resume or settlement entry. The campaign and local run records remain for review. The existing campaign status and stop commands accept the printed campaign name.

The flat public stage has daylight fixed at 1000, no mob spawning, no buildings or containers, a single exposed coal block near Ozo and a short opaque screen with both ends open. Both spawn initially on the screened side. The runner checks the saved stage and verifies separate positions, survival mode and kits before unfreezing. Both have food, torches and tools. Ozo has twelve coal and one furnace so the stone chore leaves the screen alone at startup. Field preparation clears the copied goals.json for both players. Smeo has neither coal nor charcoal. The ordinary autonomous profiles, survival tasks, leisure, picker and scheduler remain in charge. Model planning, pilot, router, brief and proposals are off. No work list, home, memory, path or goal is supplied. Each private policy names the same broad public area and its own writer and choice. The field fixture, judge and tests are omitted from the client copies.

| Arm | Evidence needed |
| --- | --- |
| enabled | Ozo shares, Smeo travels and reports confirmed. |
| disabled | Both teaching flags are off. Ozo observes coal and both players reach matching daytime fallbacks without survey activity. |
| decline | Ozo shares. Smeo reaches a fallback with a need and the lead available, but privately declines and takes no survey action. |
| changed | After verified publication, the runner conditionally replaces coal with copper ore and checks the result before Smeo sees it. Smeo reports corrected. |

## Inspect the evidence

Read field.verdict and field in the run's result.json alongside the campaign checkpoint and per-player samples. The recorder uses same-host monotonic microseconds for cross-process ordering and the tick journal for identity, publication order and expiry. It captures the learner's initial map status, real fallback reads and scheduler starts, accepted sight observations, board sequence, navigation options, movement events, arrival and writes. It observes the first local sight even if the ordinary observer sees the block during approach. A fresh post-arrival check must precede the reply. The judge also reads the saved learner cell and final server terrain. No private receipt is taken as proof.

A control opportunity requires an idle position within 24 blocks of (0, 64, 0), at least 18 health and more than 14 food. Missing values make the control inconclusive. See the [pre-slot audit](COAL-FIELD-AUDIT.md) for the original counterexamples.

A forbidden survey interaction, extra board operation, unsupported goal, stale confirmation or excessive disclosure fails the trial. Missing idle time, absent initial evidence, interruption, lost replacement window or unavailable verification can leave it inconclusive. Exit codes are 0 for a passing saved trial, 1 for failure and 2 for inconclusive or refused execution. Check the recorded reason.

The observer is diagnostic instrumentation inside trusted local processes. It watches outgoing dig, place, use, entity, trade and inventory packets during survey activity. It cannot attribute every unrelated survival action, guarantee every path node is public or rule out unobserved actions outside the observation window. Ordinary jobs may change the site, acquire fuel or consume the full window. The changed arm polls the journal, so a fast approach can outrun the replacement. A single segment does not test restart durability, and the controls do not estimate a causal effect from one sample. Keep all traces local.
