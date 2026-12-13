# Walk settlement after #691

Base 464bdd6, offline Node 22.23.5. The 500 ms pause is reachable. Keep it.

The fixture drives S.goto, Navigator, pathfinder and physics up a synthetic stone cut with a low ceiling and dirt path. Digging, escalation and ladders are disabled. At Y 62.9375 Navigator accepts the cell above the feet for GoalNear(3,64,3,3). The contract checks the actual floored cell. Its first verification sees progress but no arrival. The navigator has released ownership by the time the sync starts. Date and setTimeout advance 50 ms per physics tick. The window request resolves immediately in the fixture.

| Input after release | Elapsed from sync | Observed effect |
| --- | ---: | --- |
| No correction | 500 ms | Legacy ok, checked partial, false success |
| Position corrected at 450 ms | 500 ms | Second verification gives checked success |
| Two torches added at 450 ms | 500 ms | Partial with +2 torches in final evidence |
| Grid slot 2 filled at 450 ms | 650 ms | One shift click and the extra 150 ms wait |
| Cancel at 450 ms | 500 ms | Existing result completes, next checkpoint throws AbortError |
| New context and navigator owner at 450 ms | 500 ms | Successor retains ownership |

The exact landing and an interrupted active walk both skip sync. Five raw iron remain in the bag across settlement. The late inputs are injected independently. No claim is made about combined window and ownership races. The existing resync has no new cancellation or ownership checks. Skipping it, trusting the first reading, or treating a quick window response as final would discard observable work. No navigation, recovery, scoring or shipment logic changed.

The #677 gather fixture now runs S.resyncInventory itself under the synchronized timer. With a drop 550 ms after digging, the control without the spawn event ends at 550 ms with zero iron. The observed arm ends at 1050 ms with one iron. The fixture still simulates entity events, inventory, clicks and scheduler sleep. No server or live timing data was used.

## Smaller CPU change

Inventory diff now walks the first snapshot's keys and then only additional keys from the second, preserving order and both fresh reads. This removes the combined key array and Set for every readable inventory pair, including both walk verifications. The world channel is unchanged.

Local elapsed nanoseconds per diff, rounded. Compared the base and working diff functions in one Node process using process.hrtime.bigint(), alternating order over 11 batches of 50,000 calls each, dropping two warmups and taking the median. Each batch alternated unchanged counts with a second bag removing raw_iron, setting torch to 5 and adding two flint. Both included position changes. Outputs were compared before timing.

| Starting item names | Base | Updated |
| ---: | ---: | ---: |
| 0 | 230 | 153 |
| 1 | 336 | 226 |
| 5 | 572 | 392 |
| 12 | 1204 | 784 |
| 24 | 2372 | 1624 |

These are synthetic microbenchmarks sensitive to JIT, object shapes and host load. Savings were below one microsecond per comparison. No reduction in simulation ticks or demonstrated improvement in trip time.

## Serial verification

From the repository in PowerShell, 122 tests passed.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/skillcontract.walk.test.js test/skillcontract.test.js test/skillcontract.skills.test.js test/skillcontract.trace.test.js test/iron-final-drop.test.js
~~~
