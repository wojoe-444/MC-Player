# Does a second sighting change a coal decision?

At base `101cdce`, seeing copper at a remembered coal cell removed both coal revisit plans. **Advice stayed `default` and the choice stayed `branch` in all five shadow runs.** No decision returned a `challenger`. The second-ranked plan when coal was eligible was a revisit followed by a branch. Its presence in the ranking does not make it a named challenger.

## Six independent cases

Each fresh temporary rig saw one coal ore at (12, 48, 0) by direct sight from (12, 49.6, -3). One second later it received the indicated second sighting at that cell or none. Pursue started in daylight at (0.5, 48, 0.5) with zero coal and a goal of four coal. Its readiness check passed. No shaft descent was needed. The no-dig case prohibited digging at the remembered cell only. Off used the original coal sighting.

B means branch, R means revisit (12, 48, 0), and R+B means revisit then branch. Scores are the production planner's rounded units per minute. Each ranked plan had one trace candidate and one forecast. An excluded plan had a candidate and an exclusion only.

| Case | Recall at decision time | Ranked plans in order | Excluded | Estimate calls |
| --- | --- | --- | --- | ---: |
| Coal alone | 1 coal, available, age 1 s | B 0.37, R+B 0.19, R 0.11 | None | 6 |
| Copper replaces coal | 1 copper, available, age 0 s, no coal site | B 0.37 | None | 0 |
| Coal seen again | 1 coal, available, age 0 s | B 0.37, R+B 0.19, R 0.11 | None | 6 |
| Air | Coal site depleted, 0 observed, age 0 s | B 0.37 | R (status:depleted) | 0 |
| No dig | 1 coal, available, age 1 s | B 0.37 | R (rule:forbidden) | 0 |
| Off | 1 coal, available, age 1 s | No decision | None | 0 |

The probe queried both resources directly and repeated those checks with an independent world memory opened from each saved directory before pursuit. All six matched across reopen. The planner made one recall call per shadow run and zero when off. Re-seeing coal refreshed its timestamp without increasing quantity. Air and no-dig both screened out R before a chain could form. Copper left no coal candidate to screen.

Each shadow trace selected B with basis `shadow-default`, recorded one branch outcome and had zero invalid records. Off emitted no trace. In all six cases pursue requested exactly one tunnel (direction 1, length 48) from the stub, with its synthetic iron gain disabled. Position and inventory stayed fixed. No walk, gather, fetch, kill or learner site-change call occurred. Pursue returned false with zero gain.

## Scope and reproduction

[The serial probe](../test/forward.coal-sight.test.js) uses the existing forward pursuit rig, production pursuit, forward scoring, world memory and trace recorder. It reads the returned decision without changing the ranking. There are no measured walks or learner samples. Estimate calls are lookups against a fresh learner. The tunnel and clock are simulated. This is an offline decision check with no gameplay, teaching or evidence of real mining yield.

Run from the repository root in PowerShell. All six tests passed.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/forward.coal-sight.test.js
```
