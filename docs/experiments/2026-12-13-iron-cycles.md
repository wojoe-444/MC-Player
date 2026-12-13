# Iron deliveries after the coal runs out

Three coal covered the first three trips in every low-fuel run. The next
two ingots cost two whole logs. Converting one log into four planks at a
visible home table paid for two such trips. This mattered more than the
empty restock checks, which also occurred in runs that finished.

Each cell gives **verified ingots / picker turns**. Stop at the sixteenth
ingot or after 32 calls to `G.step()`. Every incomplete run ended with
two raw iron still in the bag and recorded as cargo. The same mission
spent three ingots on a pick, so the final bag held three fewer ingots
than the delivery total.

| Oak logs | Coal | Shield worn | 82d6991 | With conversion | Wood left after conversion run |
| ---: | ---: | --- | --- | --- | --- |
| 6 | 8 | yes | 16 / 20 | 16 / 20 | 6 logs |
| 2 | 8 | yes | 16 / 25 | 16 / 25 | 2 logs |
| 6 | 3 | yes | 12 / 32 | 16 / 20 | 3 logs, 2 planks |
| 2 | 3 | yes | 8 / 32 | 14 / 32 | none |
| 6 | 3 | no | 12 / 32 | 12 / 32 | none |

The last row keeps the existing survival priority. An eligible shield
blocks the extra craft even when the mission picker has held that step.
The two-log start still needs another fuel source for the last shipment.
The change adds up to three table batches inside existing smelt turns.
No elapsed-time improvement has been measured.

## Reproduce

```powershell
node --test --test-concurrency=1 test/worn-pick-prep.test.js
```

For the baseline I ran the same cycle fixture with the expedition and
skills modules from 82d6991 loaded in memory and recorded the totals
before the final expectations. Each run starts with two stone picks
(110 and 90 uses), stone tools, four bread, six sticks, twelve cobble,
twelve ladders, 48 torches, a table and a furnace. The picker, mission,
iron branch, tool selection, recipes, meal decision, smelt loop, cargo
accounting and daily ingot count run together. Every receipt checks
the increment, cleared cargo and daily total. Inventory, wear, cooldowns
and mission state persist between steps. Storage and seed chores start
on cooldown.

The synthetic world supplies an existing shaft and a new pair of exposed
ores after each receipt. It has no harvestable trees or stocked chests.
Movement, sight, digging, drops, equipment, consumption, recipe transfers,
inventory sync and furnace transfers are simulated. Hunger drops to 14
after receipts two and four. The clock advances 16 seconds between steps,
60 seconds on descent and ten seconds per furnace item. Unburnt fuel
returns to the bag and residual heat expires between trips. Daylight
stays fixed. This isolates fuel depletion from ore discovery, pathfinding,
network delays and night interruptions.

Only multi-item mission loads already selecting a log qualify. One visible,
reachable table batch can run with a spare slot and enough step time for
the full furnace wait. Project work stays on the ordinary path. A failed
turn leaves the existing cooldown and skips conversion on the next attempt.
Controls cover lost sight, changed cargo, hunger, combat, new fuel, project
restrictions, deadline, cancellation and phantom output. The ordinary
delivery check still requires both bag deltas at home.

## Can one more coal finish the two-log run?

With three coal in the bag and one in a nearby home chest, the first
restock brought the bag to four. All 16 ingots arrived in 23 turns.
When the first withdrawal left the window unchanged, that same coal
remained in the chest until turn 23. The last four picks were iron,
wood-stock, restock and iron-smelt. Immediately before the window closed
the bag held two raw iron and zero coal, with 14 ingots credited. Turn
24 credited the last two and cleared cargo.

Denied opens, unchanged withdrawals and an unreachable chest all left
14 delivered and two raw in cargo after 32 turns. Visible coal next to
the shaft landing gave the same result. The expedition's exposed-ore
search only requested iron, and the separate coal step requires no home.
No new mining permission was assumed.

The no-chest run picked restock five times. With a chest, two restocks
ran, including an empty second visit after a successful first withdrawal.
No chest sets a three-minute delay, while a fruitless chest visit sets
15 minutes. Extending the first delay could hide newly available supplies.

Chest approaches used the real movement wrapper with simulated pathfinder
results. A failed look goal two blocks away already resolves in range,
one pathfinder call per visit. At five blocks a blocked visit made three
calls (look, near, near). In a single-turn control the third call reached
the chest and recovered the coal. Removing that retry would lose a real
recovery path in the model. No production change or timing claim follows
from these counts.

## Timber for the last shipment

With the chest empty, reveal a four-log oak 22 blocks from home when
the eighth pair of raw iron arrives. Turn 22 ran ordinary wood-stock.
One trip to the trunk and one walk back delivered all 16 on turn 23.
There was no extra trip to remove on the successful path.

Blocking only the first return exposed a fuel loss. The walk failed
before the table was used, but its iron-smelt failure count suppressed
the plank recipe on turn 25. Both versions delivered 16 on that turn.
The old run left two logs. The new run left three logs and two planks.
The next iron-smelt run may use the existing recipe if the only failure
was that walk on the same trip. It consumes the exception even if it
fails again. The cooldown, hold, table checks and smelt budget still apply.

One protected upper log refused the whole tree, including after the
scouting walk. Missing drops produced four cuts and no fuel. Both runs
kept two raw and 14 credited through turn 32. Cancellation at pickup
propagated with the same cargo. With every return blocked, three failed
iron-smelt turns ended the mission. Both raw and all four logs stayed in
the bag. The replay stops there because the old trip is no longer active.

The serial offline tests use the picker, surface scan, group protections,
chopper, mine decisions and delivery code. Sight, movement, block removal,
drop collection, inventory transactions and time are simulated. Lighting
is on cooldown. These counts give no live timing or pathfinding estimate.

## Loaded return across dusk

The ordinary iron mission started on day 3 at tick 11300 with six logs,
eight coal, a shield and an established shaft nine blocks from the bed.
The replay advances game time by one tick per 50 simulated milliseconds,
including 16 seconds between picker turns. Sleep skips to the next day.
Lighting and shelter construction are on cooldown. The picker, doorway
approach logic, night-home loop, shipment and furnace receipt checks run
against simulated movement, bed events, ore, inventory and furnace I/O.

On #717 the normal return crossed dusk at tick 12820 and delivered two
ingots on turn 4 after sleep. Blocking just the first loaded walk left
the mission in return even after the separate shelter walk succeeded.
Four home waits passed before iron became eligible at tick 1940. It
spent turn 8 confirming arrival without walking. Turn 9 smelted the pair.

After successful sleep, night-home can now record arrival for the same
loaded return at the same home, with grounded feet, sufficient raw iron,
the original owner and time left. No credit is issued there. The regular
picker smelted on turn 4 in both runs and waited at home on turns 5 and 6.
Morning hunger took priority, moving the smelt to turn 5. The failed
iron walk still counted. Denied sleep, waking in darkness, cancellation,
owner change, mission abort, deadline expiry, displacement, airborne feet,
missing raw iron and changed cargo all prevented the new checkpoint.

Across eight shipments the blocked run reached 16 verified ingots on
turn 26 versus 31 on #717. Both slept twice. The second dusk shifted
from just after a smelt to just before one, so the total depends on the
clock alignment. Only one redundant iron action was directly eliminated.
This measures picker turns, not live travel time, server sleep behavior
or throughput. The shared sleep marker was redirected to temporary state.

## Clean restart between shipment steps

Each replay on 2b0d83f started a separate temporary mission with one
raw iron already in the bag and mined two more. After a completed picker
turn the fixture disposed the old runtime, changed the simulated PID and
rebuilt the bot, inventory, skills, goals and plan. The new runtime loaded
the real goal and mission files. No trip object or picker cooldown crossed
the boundary. The clock included the usual 16 seconds between turns.

| Stop after | Steps from restart through receipt | Shelter walks | Furnace inputs |
| --- | --- | ---: | ---: |
| Blocked loaded return at dusk | night-home, iron-smelt | 2 | 1 batch of 2 |
| Verified overnight arrival | iron-smelt | 0 | 1 batch of 2 |
| Daytime arrival before smelting | iron-smelt | 0 | 1 batch of 2 |

The two shelter walks went to the doorway and bed. All three runs kept
the original raw iron, credited two ingots and needed no repeat mining,
return job or mission start. Those counts stayed the same after the fix.
Removing both new raw iron before reload left the baseline untouched.
Suppressing either the raw debit or the ingot receipt gave zero credit.

The daytime arrival saved zero runs spent even though the picker had
charged one. A one-run mission therefore resumed with its full allowance.
The failed walk already saved its charge in the two dusk cases. After
smelting, all three checkpoints were missing the latest run charge.
Shipment stage writes precede step accounting and reset the 30-second
save timer. Successful shipment iron and iron-smelt steps now save again
after accounting, costing up to one extra atomic write per such step.
Each receipt checkpoint now shows two runs spent. The one-run control
is discarded at reload for exhausting its budget.

These serial synthetic tests simulate inventory, movement, sleep, furnace
I/O and time. They cover clean boundaries between steps only. They make
no claim about a crash during a write or smelt, furnace ownership, live
timing or disk latency.

## Synchronous mission checkpoints after #719

Counted writes to the temporary mission checkpoint from initialization
through the last picker turn, including mission start. The real store
writes a sibling and renames it synchronously. Goal files and journal
events are outside these counts. Compared consecutive serialized payloads
byte for byte with the fixture clock.

| Logs | Coal | Shield | Turns | Delivered | 4bce3f4 writes | Revised writes |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 6 | 8 | yes | 20 | 16 | 89 | 88 |
| 2 | 8 | yes | 25 | 16 | 89 | 88 |
| 6 | 3 | yes | 20 | 16 | 89 | 88 |
| 2 | 3 | yes | 32 | 14 | 89 | 88 |
| 6 | 3 | no | 32 | 12 | 79 | 78 |

Each baseline had one adjacent duplicate. Starting the mission saved
prepare, logged the start and incremented a runtime counter, then saved
the same checkpoint again. With a moving clock savedAt could differ.
A complete successful prepare now covers startup. A failed rename or
incomplete snapshot still gets the immediate second attempt. The restart
control reloads prepare with zero charged runs even after one failed rename.

In the first case the remaining 88 writes cover empty initialization (1),
initial prepare (1), shipment stages (48), phase changes (16), pause and
activation (6), and run accounting (16). Each pair of return writes has
different cargo (one then two). The saves following arrival and receipt
carry the step charges. No adjacent duplicates remained in these replays.
This saves one write per mission, with no measured latency claim.
