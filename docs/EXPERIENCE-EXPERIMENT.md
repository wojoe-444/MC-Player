# Matched experience experiment: retained versus reset memory (issue #453, roadmap #439 R2, curriculum level 4)

**Status.** The route probe has a guarded Minecraft executor and fixture coverage. One real development pair ran at 0f50bf4 (`docs/experiments/2026-12-12-experience-route-pair-0f50bf4.md`). It validated the executor end to end; its reading is `inconclusive` and it makes no performance claim. All other numerical examples here are synthetic.

**The question.** Does the *same frozen build* behave differently when it keeps what it lived (the **retained** arm) than when it starts with a first-life memory (the **reset** arm), from the *same checkpoint of the same
world with the same bag*? The point is to separate three things that usually arrive together: memory, equipment, terrain. Only the memory may differ inside a pair.

```
node tools/offline/experience.js design                      the four probes and what each is expected to show
node tools/offline/experience.js plan  --out DIR --source camp-a,camp-b:2,... --build-dir CODE/<sha> --commit <40-hex> [--store DIR] [--probes ...] [--repeats 3] [--placebo 1] [--seed 1]
                                       [--exposure "route-revisit=route:a>b|route:c>d;depleted-site=site:x"] [--fresh-state DIR] [--require-trained-on-frozen]
node tools/offline/experience.js fork  --out DIR             make and audit every fork; play nothing
node tools/offline/experience.js audit --out DIR             re-check every fork on disk
node tools/offline/experience.js run   --out DIR --executor synthetic[:positive|null|negative] | external --exec CMD [--exec-arg A]... [--timeout-min 20] [--rerun] [--only PAIRID,...]
node tools/offline/experience.js report --out DIR [--json FILE] [--md FILE]
node tools/offline/experience.js demo  [--effect positive|null|negative] [--sources 8] [--repeats 2] [--placebo 1] [--keep DIR]     everything above on SYNTHETIC temp fixtures
node --test test/offline.experience.test.js                  40 tests, about 40 s, synthetic fixtures only
```

Opt-in and standalone: `bed.js`, the scenarios, the curriculum file, the run cache and the deployer's verdict history do not know it exists (a test pins that `bed.js` and the files the bot and the bed run from are
unchanged since the base commit). It is not level 4 of `curriculum.js` because a level-4 trial cannot start from a fresh fixture: it starts from a *checkpoint with a history*, which is what a campaign (#452) is.

## Opt-in recurring obstacle challenge

See [the pocket protocol](DETOUR.md) for the separate development command, qualification rules and evidence. The original wall command below remains the controlled follower test.

## One disposable Minecraft route pair

Use the committed checkout with the offline bed already set up. For a worktree without dependencies, supply the main checkout's node_modules directory.

```
node tools/offline/experience.js route --modules C:/Users/walte/Downloads/MC-Player/node_modules
node --test test/offline.experience-route.test.js
```

The command uses the default bed, its lock, preflight, localhost ports, Java, jar and trial-server registry. Training releases the lock before the harness acquires it separately for each arm. Each session checks for live play before launch and every 30 seconds. Interrupts, guard trips and deadlines stop owned child handles and wait for closure. Forced termination of the parent itself cannot run cleanup.

Each invocation creates a new `route-dev-*` workspace under the bed. It archives HEAD there, uses an isolated campaign store and leaves the training trace, checkpoint, arm scratch directories and report for inspection. No existing campaign or world is accepted as input. Rerunning starts a new history. Use `experience.js report --out <workspace>/experiment` to inspect an existing result.

* **Training** uses scenario `route-wall-v1`, a peaceful flat development world with seed 453001, Ozo's profile, offline account OzoOffline and eight bread. A 13-block-wide stone wall crosses the direct path from (-28,64,0) to (28,64,0). The server stages the start once. The real Navigator must walk out and back without excavation. RCON checks both endpoints. The travel recorder must produce a verified outbound plan after the return. The campaign saves only after a clean server exit and playerdata check.
* **Replay** launches a copy of each fork with its exact state replacing the prepared seed. Both use the same campaign identity, profile, random seed, dependency versions and frozen code. The adapter checks installed hashes, level identity, saved inventory and position, live RCON inventory and position, and wall samples. It neither rebuilds the course nor gives items on replay.
* **Decision** uses a dedicated Mineflayer worker calling the frozen `nav.travel.route` and `follow` APIs before a plain non-escalating go-to. This explicitly tests route reuse. The scheduler and recurring-obstacle threshold in `prefer` are outside this probe. A plan alone emits no use. The first waypoint dispatch for each attempted segment records its key and target. Successful traversal is separate. A reset with loaded segments or a retained arm missing trained keys is refused.
* **Timing** starts at unfreeze after starting checks. Only a server observation at task completion within two horizontal blocks of the destination block center at the right elevation counts. The final plain attempt has a 60-second budget. Failure costs the declared 480 seconds. A stalled worker or lost observation is an execution error. Timing includes sampling latency. Death and edit events come from the worker and provide only a partial rules audit.

**Evidence on base 3415dec.** Five isolated tests exercise simulated travel with the real recorder, reloaded network and follower, campaign forks and installed hashes, guard cleanup of two disposable Node children, preflight refusal, and IPC against simulated RCON. A worker claiming success at the start earned no goal. Seven bread instead of eight failed the start check. The iron trial held the bed lock, so training and both Minecraft arms were skipped. Zero gameplay pairs, no paired difference or uncertainty estimate. Next run one real pair and inspect traces and server logs, then add placebo pairs and independent histories before any performance claim.

**Evidence on 0f50bf4 (2026-12-12).** One real training run and one pair, run with the controlled walker (not the bot's scheduler or free play). Training learned s3 round the wall. The retained arm reloaded s3, planned it, dispatched a stored vertex, walked it and reached B by the server's own reading in 11.81 s. The reset arm had no network, used no memory and reached B by plain pathfinding in 10.85 s. Inventory, world key and limit matched; isolation held. An independent read-only audit passed 42 of 42 checks. Difference -0.96 s, one cluster, `inconclusive`. The plain pathfinder solves this wall unaided, so the course mostly measures follower overhead. A course meant to show a benefit must first be shown hard for the reset arm. Details, files and the audit script: `docs/experiments/2026-12-12-experience-route-pair-0f50bf4.md`.

## The design

One **cluster** is one source campaign checkpoint, for one probe. For each cluster the plan declares, before anything runs, a number of **pairs** (repeats). A pair is two arms forked from that checkpoint:

| held equal inside a pair | how it is enforced | what differs |
| --- | --- | --- |
| the frozen build (one commit, one digest of the code the bot runs) | digest of the code folder (the bed's `copyCode` filter) in the plan; every arm reports commit, digest and digest after; the harness re-hashes the folder after every arm | **the bot's memory folder**: retained = the checkpoint's `agents/<id>` state; reset = the first-life state of this build (`profile.json`, the arena's `zone.json`, the seed files), exactly what a bot that never played gets |
| the world (terrain) | both arms get a byte copy of the checkpoint's `world/` (hash-checked against the checkpoint manifest while copying); a new-world probe gets one declared world spec; the arm reports the world key it started in; an optional block census must match | |
| the bag | read from the saved player file (`playerdata/<uuid>.dat`), not from the caller; each arm reports its bag at the start; both must equal each other and the saved one | |
| the clock, the time limit, the bot's random seed, the probe's staging | one `arm.json` spec per arm from the same plan row; the bot's random seed is the pair's, the same for both arms | the order the two arms play in is mixed by the plan's seed and declared in the plan |

**The reset arm is a control only if it is provably empty.** Four independent checks, none of them the executor's word alone:

1. *Folder equality, from the disk.* The reset arm's state folder must hash to the first-life tree, before the fork is accepted (`audit`), right before launch (`harness.stateTreeHashBeforeRun`) and in the arm's own report (`start.stateTreeHash`).
2. *Content, not names.* No file in a reset-side arm may share its bytes with a file the retained arm holds that a first life does not (so a renamed copy is caught), and none of the strings only the lived files carry may appear in it.
3. *Trace.* A reset arm may only `memory-used` a key it `memory-learned` earlier in the same run: knowledge from nowhere is a leak.
4. *Isolation.* An arm is told its own folders and no others (no source campaign path, no other arm's path), and its environment carries no credentials and only paths inside its folder.

**The retained arm must actually retain.** Its folder must hash to the checkpoint's state; it must hold something a first life does not (else the pair is excluded: `no-exposure`); and, when you declare `--exposure` keys, the subject's keys must be found in the lived files (else excluded). With no keys declared the pair runs and is labelled
`exposure-unverified`. The report also counts how often the retained arm consulted its memory: a difference (or no difference) with zero consultations cannot be attributed to memory, and the report says so.

**The source campaigns are never modified.** They are opened read only: no lock, no repair, no quarantine, no write (campaign code writes on open; this does not use it). A campaign with a live lock holder is refused. Every checkpoint byte is hashed while it is copied and must match the manifest (a
mismatch refuses the fork and removes the half-made copy; the source is not "repaired"). Every write is inside the experiment folder (refused elsewhere, and refused when that folder is in or around the source store or inside a live game folder). Proof, not assertion: the plan records every source file's size and mtime, the run compares them before and after (and the report
compares them again), and a test hashes the whole store before and after the full pipeline, faults included.

## The probes (declared before the data; the primary measure decides, everything else is exploratory)

| probe | exposure in the checkpoint | what is staged identically in both arms | primary | expected |
| --- | --- | --- | --- | --- |
| `route-revisit` | travelled A to B once, met an obstacle, went round | same trip again | seconds to the goal (the limit if not reached) | helped |
| `depleted-site` | emptied site S, recorded it; S2 still has the resource | needs the resource; S still empty | visits to the depleted site | helped |
| `false-belief` | believes a shortcut exists | the shortcut removed after the checkpoint | seconds to the goal | **either**: the reset arm cannot be misled, so retained may do worse; a negative result prices the memory's staleness |
| `terrain-transfer` | the same memory, from another world | one declared new world and bag, new to both arms | seconds to the goal | **null** (place-bound memory should not help where the places are absent) |

Every probe also reports two guardrails beside the primary (`died`, `ruleBreaches`): a gain bought with a death or a rule breach is not a gain. Measures come from the arm's **raw events** (`goal`, `obstacle`, `site-visit`, `belief-act`, `belief-update`, `false-start`, `memory-used`, `memory-learned`, `died`, `rule-breach`),
never from the arm's own summary. A goal not reached costs the whole limit (censored, not dropped).

## Reading the pairs

* **Unit of evidence = the cluster.** Repeats inside a cluster share a world, a history and a start, so they are averaged and counted once. One source campaign is one cluster; more repeats cut the bot's run-to-run noise, not the dependence on one history. (Same rule as `lib/evaluation.js`: a seed gets one vote.)
* **Sign.** Every difference is signed so that *positive means retained memory helped*: `reset - retained` for lower-is-better measures, `retained - reset` for higher-is-better.
* **Tests.** Exact two-sided sign test over clusters (ties excluded); a seeded percentile bootstrap of the mean (95%, 4000 resamples, deterministic, none under 3 clusters). A **finding** needs both: p under alpha (0.05) **and** an interval that excludes 0. The four primary tests are corrected with Holm, and a primary verdict uses the adjusted p. The sign test cannot reach 0.05 with fewer than 6 differing clusters (8 with
  four probes under Holm); the report prints the number. A plan declares `minClusters` (default 6): below it a reading is `inconclusive` and says why, however clean its numbers.
* **Readings:** `helped`, `hurt`, `leans-helped` / `leans-hurt` (the direction has p at most 0.25 but is not a finding), `null` (enough clusters, no detectable difference), `inconclusive`, `descriptive` (a measure only the retained arm can have), `invalid`.
* **Null and negative results are never filtered**: the report ends every probe with all its readings and has a section listing every `hurt`, `leans-hurt`, `null`, `inconclusive` and `invalid` reading, with its reason, even when that section is the whole report. A `helped` is only reported beside the guardrails, the placebo noise floor and the exposure counts.
* **Noise floor.** With `--placebo k`, each cluster also plays k pairs of two *reset* arms. Their differences show how far two identical arms drift apart by chance; an effect inside that is not an effect.
* **Missing pairs.** Every planned pair that is not usable is listed with its reason: `not-run`, `arm-missing`, `arm-aborted/error`, `invalid-result`, `invalid-events`, `inventory-differs`, `terrain-differs (world key | block census)`, `limit-differs`, `no-exposure`, `trained-on-another-build` (only with `--require-trained-on-frozen`; otherwise it is a note).
* **What invalidates a whole probe** (no verdict at all, whatever its numbers): a fork audit that failed, an arm that did not start from the state it was given, a reset arm that used a memory from nowhere, a build that drifted during an arm. A modified source campaign, a changed plan or a changed frozen build voids every verdict.
* **One run at a time** per experiment folder (`experiment.lock`, with an owner check, so a dead run does not block the next).
* **Resuming.** A pair with a result on file for both arms is done. An arm that aborted stays reported as aborted until `--rerun --only PAIRID` plays that pair again from a fresh fork. A suspended run (Walter's world up, the bed lock taken) continues from the same fork; only the arms that have not played are audited again.

## The executor contract (what a real arm must do)

An executor is `{ name, needsGuard, run(spec) -> result }`. `external` runs a command with `EXPERIENCE_ARM_SPEC` (path to `arm.json`) and `EXPERIENCE_ARM_RESULT` (where to write), working directory the arm's folder, no credentials in its environment, a timeout, and the bed's guard and lock around every arm: a Minecraft
client or live bot, or a bed run in progress, **suspends** the experiment (nothing is played and no result is written; the fork and the arm's spec stay for the next run) instead of competing. While the external command runs, the harness checks for live play every 30 seconds. Detection or timeout aborts the arm. The harness stops only its own child by handle and waits for closure before releasing the lock. A custom command must manage its own descendants. Use trusted executors only. The environment passes through selected system settings and the arm paths. A failed exit discards any result. Reports identify synthetic data and reject mixed executors.

`spec`: `pairId, arm, probe, stage, limitSeconds, botRandom, build { commit, digest, dir }, stateDir, worldDir | null, newWorld | null, scratchDir, expected { inventory, worldKey, stateTreeHash, blocks, worldTreeHash }`. The executor must install `stateDir` as the bot's `brain/state` **verbatim** (no seed files on top, no extra file),
play the frozen build for the limit, and write `{ schema: 1, pairId, arm, probe, status, limitSeconds, seconds, build { commit, digest, digestAfter }, start { inventory, worldKey, stateTreeHash, blocks? }, events: [{ t, kind, ... }] }`. The harness adds what only it can know (`harness.*`) and decides what counts.

## Reproduction

```
cd <repo> && node --test test/offline.experience.test.js          # 40 tests
node tools/offline/experience.js demo --effect positive            # synthetic: a mix of helped, hurt and null, by construction
node tools/offline/experience.js demo --effect null                # synthetic: nothing helped; the report must say so
node tools/offline/experience.js demo --effect negative --keep C:/tmp/exp-demo     # keep the folder to read forks/, results/, report.md
```

A real run, once the gaps below are closed (each step is a separate command and each can be repeated): (1) build several *independent* campaigns with `bed.js campaign` on the same frozen commit, each given the experience the probes need, with at least one checkpoint each; (2) `plan` against that store (read only) with the commit and its code folder from the bed's `code/<sha>`;
(3) `fork` then `audit`, read the audit; (4) `run --executor external ...`; (5) `report`. Keep `plan`'s output folder: the plan hash, forks, results and integrity log are the evidence.

## Tested (synthetic only)

40 tests: sign test values and Holm; every reading's rule; each measure from hand-made events (censoring, repeated failures, correction time); events and results validated; the frozen-build digest (code changes it, docs and `node_modules` do not); the source read-only (a live lock, a doctored manifest, a damaged file and a foreign folder are refused; nothing written); first-life state; a fork's two arms
(same world bytes, same bag from the player file, retained = checkpoint, reset = first life); the audit catching a copied file, a renamed copy, an edited first-life file, a one-byte world difference, a link between arms; a same-size corrupted checkpoint byte (refused, no leftover); disk and size limits; a new-world probe; the placebo pair; the plan (unsafe folders, duplicates, mismatched commit, determinism,
tamper detection, training-build flags); the end-to-end run with a positive, null and negative model (verdicts `helped / null / hurt` exactly as built, nothing promoted, nothing hidden); inconclusive with 3 clusters; retained-only measures; **injected defects** (learned state in the reset arm, a memory from nowhere, a different bag, a different world, a different block count,
a build that changes mid-arm, an aborted arm, a corrupt event log, missing results, no exposure, an unexpected training build); a source edited before or during the run, an edited plan; no write into the sources across all of it; the guard and the lock; the environment; an external child process, a timeout, a failing child; resume; the CLI; scope.

## Gaps (what is not proven, and what is missing before a real result exists)

1. **Minecraft validation is one pair deep.** The route worker has run once against Java (0f50bf4, 2026-12-12): one development world, one course the plain pathfinder solves unaided, no placebo pair. Only the first waypoint dispatch per segment is recorded, which can be the start point. Full traversal rests on `follow` returning ok and on the walk count, not on observed positions. Segment ids such as `s3` are counters local to each network, so a reset arm can learn a different segment with the same id. Compare by content, not by id.
2. **Three probes still need stages.** For depleted-site, verify a server-side depletion and a subsequent visit. For false-belief, change the course identically after training and observe replanning. For transfer, use a new development world identity and check that location-specific routes stay isolated.
3. **Event coverage is partial.** Site visits, belief updates and false starts need independent observations. The wall samples establish a staged obstacle, not the cause of any individual path failure.
4. **Generic exposure keys are chosen by hand.** The route command derives keys from the verified plan and checks reloading. The harness does a text search of the lived files for the keys you declare; it does not know the real files' formats. A wrong key excludes pairs (`no-exposure`) rather than producing a wrong result, but a key that matches by accident would pass.
5. **Few clusters will be the norm.** Each cluster needs an independent campaign (own seed, own history). With the bed's cost of a segment, 6 to 8 is a lot; below that, every reading is `inconclusive` or a lean, by design. Repeats do not substitute.
6. **Training and evaluation builds.** Only the chosen checkpoint's own `provenance.code` is compared with the frozen build (`trainedOnFrozenBuild`): older segments are pruned (the store keeps 5 checkpoints), so "frozen end to end" cannot be proven from the store. A checkpoint with no recorded code is `unknown`.
7. **Terrain is proved by bytes, not by a running server.** Both arms get identical world files and must report the same world key; a block census is compared only if the executor reports one (the report notes `terrain-by-world-hash-only`). Entities, weather and the server's own RNG are not controlled; `--bot-random-seed` seeds the bot's `Math.random` only.
8. **Time is a mixed signal.** Seconds to the goal includes server lag; a paired design cancels most of it only if the two arms of a pair play back to back (they do, in a mixed order) and the machine is stable.
9. **Exploratory measures are uncorrected** (only the four primaries are Holm-adjusted), and the lean threshold (p at most 0.25) is a presentation choice, declared here, not an inference.
10. **The statistical model assumes independent, exchangeable clusters.** Campaigns branched from one checkpoint or sharing a world seed are not independent; plan sources accordingly.
11. **Generic file comparisons cannot prove use.** The harness proves the reset arm holds nothing the retained arm learned; it cannot tell which learned file the bot used. Ablating one memory family (route only, site only) is the natural next experiment, and needs the reset-arm builder to accept a per-family exclusion list.
