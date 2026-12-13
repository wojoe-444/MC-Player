# Settlement diagnostic rehearsal

Use one fresh, disposable development campaign after the teaching and route slots. The question is whether one supervisor replacement can be reconstructed from server disconnects, client startup phases and independent worker timing. This intervention excludes the segment from bakery performance comparisons. Keep the unchanged game verdict separate.

## Before play

Run both the CLI and bots from clean commit `cd97b9c14adda2b2a48706e6bc85d0bb875643fb`. Use the dependency paths and proposal review in [the field procedure](SETTLEMENT.md). Check the unique name is unused, normal guards and lock are available, the viewer and dashboard are disabled and the game server binds only to loopback. Record known competing workloads. Do not induce load. Yield to other bed use or live activity.

```powershell
$rev = git rev-parse HEAD
$name = 'settlement-diag-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$draft = node tools/offline/bed.js campaign create $name --scenario settlement-v1 --set legacy --bot 'ozo,smeo' --board --negotiate | ConvertFrom-Json
$draft | ConvertTo-Json -Depth 12
```

Review the actual site, permissions, private offers, inventory and proposed edits before applying the isolated bakery approval. Stop on a discrepancy. Retain the raw proposal privately. Run only the new campaign.

```powershell
node tools/offline/bed.js campaign run $name --commit $rev --minutes 12 --host-canary --approve-bakery $draft.proposal.id --bot-random-seed 465
```

At four minutes from the runner's clock-start message, use a second shell in the same checkout with the same name. Request exactly one restart via `node tools/offline/bed.js campaign restart $name --agent smeo`. Confirm acknowledgement in the lifecycle. Leave the built-in supplier restart untouched. No direct process termination, retries, guard overrides or scratch log retention.

After shutdown run `node tools/offline/bed.js campaign verify $name` and `node tools/offline/client-loss.js <run-directory> --json`. Check lock release, port availability and owned-process cleanup. Keep raw files private and report aggregate observations only.

## Decision recorded before the trial

Require at least 690 seconds of uninterrupted harness operation, a verified checkpoint and all of the following.

- Accepted host data spans at least 90% of the play interval. Measure the intersection of the observed time range with play. Report the largest gap separately, since span alone cannot establish continuous sampling.
- For each launch, match the supervisor record by player, PID and lifetime to a complete successful require, setup, register and start batch. Require untruncated client logs for both players. Reused PIDs alone cannot identify lifetimes.
- Smeo has one other requested restart. Without extra events, expect two Smeo launches and one Ozo launch. Reconcile every additional launch separately against automatic, supervisor and planned events. Require non-null launch counts matching the independent logs.
- The requested Smeo disconnect has a host window and client lag summary in the diagnostic. An empty list of overlapping stalls is valid. A missing summary is unknown.

An unavailable slot, interrupted play, missing restart, clock reversal, truncated record or ambiguous lifetime makes the result inconclusive. Report infrastructure errors separately. On a clean completed run, missing expected files, unexplained count mismatches, absent startup instrumentation or a diagnostic exception fail the instrumentation check. Record any natural timeout separately. Zero timeouts cannot establish recovery from [the historical client losses](SETTLEMENT-465-CLIENT-LOSS.md).

For stalls of at least three seconds compare the reported interval with overlapping worker gaps, allowing a second for timestamps. A gap of at least two seconds covering at least half the stall suggests shared delay. Gaps at most 1.5 seconds throughout with a quiet peer and server suggest a local delay. Otherwise report ambiguous, including missing coverage. These are exploratory clues. Worker writes, scheduling and clock changes can all delay the canary. A requested restart alone cannot validate automatic recovery.
