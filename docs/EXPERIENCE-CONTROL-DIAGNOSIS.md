# Synthetic negative control, 12 December 2026

The frozen precheck at `eb67a60` (recorded in `bb901e5`, test 38) reported four
`inconclusive` primaries for the negative model. Each probe planned eight
independent campaigns with one pair each. The minimum was six. Classification
checks that minimum before significance, so each probe had at most five usable
primary differences. That leaves at least twelve missing differences across
the four probes. Holm adjustment alone cannot produce this verdict.

The transcript has no pair IDs, counts or runner status. A refused run, failed
forks or excluded pairs could all lose data. The test discarded the runner
result, and analysis only sees “no fork was made” for a failed fork. The old
log cannot distinguish these causes. No path error was recorded. The synthetic
executor requests no game guard or bed lock.

The temporary checkpoint store already supplies synthetic free space. Forks
independently queried the host filesystem even with a zero reserve. An unknown
reading refuses a fork and the runner can still finish with `done`. The
regression injects that refusal and an aborted arm in separate pairs and checks
that the assertion reports both reasons. This demonstrates a failure mechanism
without establishing that disk readings caused the original loss.

Only the three-effect test now supplies the same synthetic capacity to its
temporary forks. It requires all 64 arms and eight primary clusters per probe
for each effect before checking the original verdicts and Markdown. File
copies, audits, real writes, production limits and guards are unchanged.
These synthetic checks establish no field result.

All three focused checks passed serially on Node v22.23.5 with the offline
modules available (446.385 seconds). All four negative primaries read `hurt`.

```powershell
node --test --test-concurrency=1 --test-name-pattern="^run: (synthetic control diagnostics|a null effect)|^fork: a checkpoint byte" test/offline.experience.test.js
```
