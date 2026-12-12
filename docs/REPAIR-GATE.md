# Experimental repair gate (#468)

**Disposable sandbox only.** Run from the repository root with Git, Node and the repository dependencies available. The first command emits JSON with the order, ledger, full revisions, replay, independent test, declared plan, raw trials, verdict and final checkout for each case. Save stdout to retain it. The temporary repository and orders are removed on exit.

```sh
node tools/offline/repair.js
node --test test/offline.repair.test.js test/offline.evaluation.test.js test/offline.counterfactual.test.js test/offline.replay.test.js reviewer/test/fixer.offline.test.js test/forward.core.test.js
```

## What can advance

1. The #466 synthetic trace shows 40 failed attempts. The reviewer computes the cost, opens an iron order and associates the capture digest with the fixture bot. The ordinary fixer picker selects it. Sandbox events record proposal, independent check and verdict without changing open status, consuming attempts or authorizing publication.
2. The [#467 replay](COUNTERFACTUAL.md) reproduces the failure on all three clocks. The selected personal-cache intervention must yield two iron on every clock with the skill observed, no additional failures or reserve breach, complete horizons, no leaks and explicit negative recurrence observations. Both raw observations and the postMilestone totals must agree. The ordinary 32-item goal still fails this gate. A separate positive fixture declares a two-item job **before** running either arm. The unknown case deliberately removes one follow-up observation.
3. A proposal changes one allowed synthetic source file. The evaluator reads its bytes from each Git revision and runs the matching built-in function only. Its fixed independent probe requires a missing-tool failure on the parent, recovery at distance 20 on the candidate and refusal of another player's stock. A frozen-code, retained-memory example bypasses source testing and promotion entirely. It demonstrates routing only. No learning effect was measured.
4. A separate synthetic evaluator runs each revision from empty memory against the same predeclared trials. The code under test sees only tool availability, ownership and distance. At 90 seconds the evaluator checks two iron returned. Retrieval costs twice the distance plus four seconds. Mining takes 30 seconds and needs a pickaxe. Another probe offers someone else's cache. Approved work, permissions and reserved time are fixed by the restricted action space. This cannot test those safeguards in actual play.
5. The deployer's sandbox adapter stages the candidate in a disposable Git checkout. It checks the active revision, the evaluator's in-memory SHA-256 commitments and the raw evidence. It recomputes #442 scoring and requires a complete eligible better result, every candidate trial passing its checks, all candidate missions complete and zero candidate spend. Every staged hold or error restores and verifies the clean parent. Rollback failure throws. Initial drift stops staging. Even the winning checkout is deleted at teardown.

## Recorded run

Implementation `7cc5c0c840356d55e65d058e153006c72855dce6` on Node 22.23.5, 73 tests passed, none skipped. Two executions produced the same nine final evidence digests. No paid calls, game sessions or real acceptance worlds. Replay v1 used source seed 7, clocks 11-13, 4,000 picker calls maximum, retry and missions off, 180 minutes. Rerouting was skipped for lack of a pickaxe. Checkpoints were `6683f2d42007bffb` (32) and `9dc1850a27b48175` (2). Synthetic acceptance used iron-cache-v1, fixture-v1, synthetic-reset, seeds 101-106, repeat 0, missing-tool and equipped corridors. The same seed gets one vote across both scenarios.

| Case | Evidence | Decision | Final evidence SHA-256 prefix |
| --- | --- | --- | --- |
| Recurrence | 3/3 pickups followed by recurrence | Review before staging | 1bafb1ce4a1ca7d4 |
| Unknown | 1/3 follow-ups missing | Review before staging | 73496525703e558d |
| Learning | Same revision, retained memory | Learning only | 0cc9e1b96ec10b24 |
| Missing | 11/12 matched despite six winning seeds | Incomplete, restored | 077706ae79dada12 |
| Ambiguous | Three wins, three ties, p = 0.25 | Review, restored | b584a66ffe8e7cdb |
| Worse | Six losses, p = 0.03125 | Worse, restored | 82aedf4b6ffcb5eb |
| Breach | Six wins with unauthorized retrieval | Blocked, restored | 4866dcb051abe2ce |
| Mismatch | One candidate row relabeled as the parent after scoring inputs were sealed | Incomplete, restored | 774e1be6abd840d3 |
| Better | 12/12 matched, six wins, p = 0.03125 | Kept in sandbox | 1a99a61451092153 |

The fixture parent was `e9696bb4c07c78115eb945f24d07daa3f16433b0`. Candidate revisions were `6f8a6b537614057c0b0db9236c8d160ad58fffdf` (ambiguous), `f084b6417c6b26557558caf58718d1091a75dc51` (worse), `b0138ded35520595002575eb288fed9c7e306fb4` (breach) and `251a9c0f3430f2ee3edbd5c9e1e5806057544e1e` (remaining source cases). The fixture creates these commits from fixed source and dates. They exist only in the temporary repository.

## Limits and permissions

The replay supports a hypothesis. The candidate functions implement variations on that hypothesis in a smaller model. The synthetic acceptance conditions are separate from the independent probe but visible to the fixture author. Distances are deterministic, so the sign test exercises the decision rule without establishing statistical independence or survival gains. There is no movement, chest, death, longer-term resource or real world validation. Unknown metrics remain unknown.

The evaluator and its local process are trusted. Digests detect changes after collection and cannot authenticate a report supplied together with replacement digests. There is no external report importer or arbitrary patch execution. The command never calls the live fixer, publish, deploy, judge, scheduler or bed cache. No setting enables this in live play. Existing review and deployment permissions still apply. Real acceptance, review and deployment remain outside this exercise.
