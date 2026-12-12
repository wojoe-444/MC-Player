# #445 / #469 wood retry evidence

Local fake clock and six development seeds against c946079. No live play. The [previous results](retry-445-follow-up-validation.md), judge and thresholds stand.

## Real steps

[Integration tests](../../test/autopilot.retry.wood.test.js) drive G.step with fake blocks, sight, navigation, dig and pickup. The contract, picker, chop loop and mine run. Storage and eat stand-ins test scheduling. Restarts reconstruct the retry runtime from its file.

* Wood calls ensureWoodForTools then chopTree. Wood-stock uses the farm or chopTree and optional walks. Neither used gather for these failed chops. Absent trunks and visible trunks that resisted digging produced no-target via the step reason. Failed goto to a distant unseen trunk produced no-effect via the contract. Full bags and farm refusals also produced no-effect. Legacy walks are unchanged. Hidden logs supply no retry sighting.
* Both steps stayed within two attempts per rolling hour after escalation in eight hours of alternating failures with 23-minute restarts and four hours of new unusable sites with 15-minute restarts. Inventory gains reopened both on the first fresh observation. B5 and B6 are mandatory. B5 measured 1.38/h.
* With the failed trunk still present, a different eligible column yielded wood on the next one-minute look when budget remained. With two recent failures, distinct-site waits were **14 and 34 minutes**. A higher log on the same column waited **39 minutes**. These exceed the ten-minute target. Permission and sight cannot predict a successful dig. A changed farm policy alone, distant tree or full 24-column history can require a clock probe. Cooldowns and other work can delay selection.

## Unchanged replays

Run `node --test test/autopilot.retry*.test.js test/fix-step-wood*.test.js` and `node test/retry-comparison.js`. Worst hour across 12 pairs was 5-7 runs for the historical control (ec24d7190cabf99f) and 2 for this change. The harness reconstructs the original skills file in its temporary control.

Measured the repaired rows of `test/retry-follow-up.run.js` via its exported `one(case, 'repaired', seed)`. All 114 combinations reached nine hours without evaluator leaks. Worst dry hour after warm-up was 2 in every row. Maximum storage and farm gaps were 6.9 and 12.8 minutes.

| Fixture including no-churn variants | Minutes from scheduled return to productive wood |
| --- | --- |
| F1, flicker then identical visible signal | 42.1-44.4 (M2v miss) |
| F2, delayed log gift | 10.6-11.1 (0.1 from actual gift) |
| F3, invisible return | 13.8-15.3 |
| F4, first visible signal | 0-3.1 |
| F5, mixed codes then delayed gift | 9.9-10.5 (0.1 from actual gift) |

F1 supplies the same synthetic sighting before and after the hidden success transition. It cannot identify a new tree. The gift step runs every 15 minutes, so the clock from scheduled return includes time before the bag changes. These measurements do not estimate field latency.

## Integration rerun

One combined run passed 112 of 113 tests. E1 reported a second dry spell of 5, 2, 2, 2, 2, 2 failures in the worst hour across the six seeds. That case passed alone. A subsequent suite invocation exited unsuccessfully without captured assertion details. The direct rerun passed all 11 validation tests. Changing the random direction used by exploration changed attempt timing with the duration seed held fixed. This does not establish the cause of the failed assertion. Treat the two-per-hour result as conditional on the observed runs pending reproducible replay.
