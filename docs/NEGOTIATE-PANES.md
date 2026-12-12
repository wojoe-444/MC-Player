# Private glass budgets (F3 development experiment)

Settlement-v1 remains a scripted coordination trial. This separate experiment asks whether two copies of the ordinary negotiator can make different decisions with identical public evidence. Run only the dedicated synthetic tests from the repository root with settlement disabled and BOT_NEGOTIATE unset.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/negotiate.panes.test.js
```

## Decision

With negotiation already enabled, a private profile can opt in with `"trade": {"devPaneBatches": 1, "keep": {"glass": 2}}`. Omit the batch count to leave the experiment off. Valid values are integers from 1 through 10. Each planned recipe costs six glass. Keeping those blocks protects the bot's ability to make its own panes. The normal reserve and other open promises further reduce supply. A bot asks only for the gap between its recipe inputs and current stock, capped by the trade limit. It accepts partial progress. A reserve alone creates no demand.

The existing pilot evaluates trade-ask while idle and healthy. Explicit wants take precedence. The project gets one request per fresh glass history, even across a restart. A refusal, cancellation or partial fill does not generate a new project request. The ordinary engine answers, accepts, tracks promises and rechecks stock. The normal director controls handover. There is no new task, model, reward, permission or access to another bot's state.

## Independent checks

Both bots start with a one-batch plan and a two-block reserve. Smeo has two glass and asks for four. The test compares the complete public request view and clock before any answer. Each row changes only Ozo's indicated private input.

| Ozo's budget | Expected reply |
| --- | --- |
| 12 glass | Offer four |
| 10 glass | Counteroffer two |
| Reserve five | Counteroffer one |
| Four already promised for a greenhouse | Refuse |
| Two planned batches | Refuse |

The judge uses precomputed quantities, board authors and references, holds, both inventory deltas, receipts and consumed units. Replaying the successful four-block transcript fails on all four changed budgets. No single reply can satisfy the matched rows. Swapping just the starting inventories reverses the supplier. Five glass instead of two reduces the request to one. Sufficient stock or disabled demand yields silence.

The fixture uses separate temporary memory and negotiation files, a real shared board and the real pilot in execution mode with a synthetic scheduler. Both modules restart after acceptance. The same private promise IDs must survive, close once and produce a single simulated transfer. An active autopilot blocks project initiation and delivery. Holds confer no permission.

## Limits and future gameplay recipe

This tests a deterministic budget policy. Profiles supply the project, the bots do not invent it. Nothing crafts panes or values alternative builds dynamically. The budget stays in force until reconfiguration. Requests are snapshots and do not track unrelated gains after publication. The fixture simulates reach, inventories and pickup, advances a synthetic clock and invokes ordinary ticks directly. It tests recovery before delivery, not arbitrary crashes. It provides no gameplay, survival, leisure or learning result.

For a future separately authorized development game, use a fresh two-player board and fresh private histories per row, normal negotiation and pilot settings, and no settlement or bakery project. Prepare the inventories and profiles above privately before the first pilot opportunity. Keep public surroundings, clock, reach and visibility matched. Let ordinary survival, refusal and free time run uninterrupted. Repeat with inventories swapped. Retain the public board before the answer, each player's own inventory observations and promise history separately for offline review. Compare only matched requests and require both sides of delivery. Record missed opportunities, interruptions and refusals without forcing completion. Keep these runs out of settlement scoring and held-out studies.
