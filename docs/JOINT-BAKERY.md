# A shared bakery (#464, #439 R4)

The small station has two adjacent cells. The supplier places a barrel, the baker places a crafting table east of it, and the supplier sees the table before stocking the barrel with three wheat. The baker inspects the barrel by taking the wheat and crafts one loaf at the table. The supplier then sees both blocks again and checks for an empty barrel. The loaf stays with the baker. Neither player throws food on the ground, transfers its food reserve or opens an existing storage block.

## Opt in for an isolated campaign

Requires two writers, a tick board in a campaign world, negotiation and experience memory. The negotiation module installs a low-priority idle scheduler routine only if the player's private state directory contains joint-bakery.json at startup. No new runner flag. Example proposal for one player, pending approval

```json
{
  "world": "campaign:example:1",
  "dimension": "overworld",
  "xyz": [0, 65, 0],
  "run": "bakery-1",
  "preferences": { "supplier": 1, "baker": 0 },
  "workload": 0,
  "willing": true,
  "approved": null
}
```

Both sides need the same world, dimension, barrel coordinates and unique run name. Give each its own tastes and workload. A negative or missing preference excludes the role. The bid uses store/craft success estimates from skilllearn (0.8 without evidence), open negotiation deals and declared workload. Baking pays the greater workload penalty. Negotiation's never and spare checks protect private stock and other commitments. A bid shares scores only. Each side computes the best feasible split, breaking ties by writer order, and confirms its own agreement on the board.

Review the two cells, the three wheat, the loaf, participants and the campaign epoch. The proposal id is visible as bakery.id in negotiate status or can be calculated offline with require('./brain/joint/plan').plan({ ...config, players: ['ozo', 'smeo'] }).id. Only after human approval put that exact id in approved on both sides. It binds the version, world, dimension, footprint, recipe quantities, run and sorted board writers. Approval is a trusted local file, never a board grant. Set willing to false or remove approval to cancel on the next eligible turn. For rollback, let both sides observe cancellation, then remove the files and restart. No rollback digs up blocks or takes back stock.

Stage both players in sight and within four blocks of both empty cells, with visible solid supports (dirt, grass block, cobblestone or stone), space for ingredients/output and the ingredients and blocks in their own bags. There is no travel, terrain preparation or sourcing in this experiment. The scheduler runs at priority 10 only while idle and applies its outdoor safety gate. Each player pauses below 14 health, at 14 hunger points or less, or without a promise ledger. Ticks 2000 through 9000 are left entirely to the players. A turn rechecks safety, preemption, dimension, approval and its lease before mutations. A server packet already sent cannot be recalled.

## Recovery and lessons

* Scope and authority are different. The first overlapping site offer in journal order wins, even across run ids. A common one-unit offer covers both cells. A 400-tick hold serializes world actions, including shared access to the barrel. Each writer reconstructs projectjoint claims, handoff and attestations from the board. The site owner retracts the offer on terminal reconciliation. A stop or final inspection frees the site logically even while the publisher is away. Abandoned holds expire, and bids and offers have a 480000-tick lifetime.
* Persist intent before acting. Store the private bag baseline locally, then journal the start. After reconnect compare the actual cells, barrel and relevant inventory deltas before retrying. A missing baseline, changed stock, foreign block or lost visibility blocks progress. Neither player takes over another's inventory or attests to its own build. A missing partner pauses the dependent work until return or cancellation. Use a fresh run after expiry.
* A withdrawal needs evidence at both ends. A successful call or an empty barrel alone is insufficient. Only matching deposit and withdrawal receipts create a handoff. A pre-existing bread stack cannot satisfy completion. The baker measures minus three wheat and plus one bread, then the supplier independently checks the site. The supplier cannot read the baker's inventory.
* Trust is cooperative. Records are validated for writer, order and expected evidence shape. A dishonest writer can fabricate an exact receipt. A same-type replacement or unrelated changes reproducing all expected deltas during disconnection may be indistinguishable. The lease cannot fence arbitrary outside edits or an in-flight server action. A blocked turn can retry and spend board events. The players may need to cancel a persistently blocked job. A hard client loss during a partial transfer needs manual reconciliation when measurements are ambiguous.

## Reproduce the offline evidence

Base 056aacf (#497). Scenario v1 is deterministic, with no world seed, model, paid calls or network. The fixture starts Ozo and Smeo at a fixed site with opposite preferences, a barrel, table, three wheat and 64 bread each. Tests also reverse roles, inject workload and exercise refusal. Use the commit containing this document for the implementation revision.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/joint.bakery.test.js
$files = Get-ChildItem test -File | Where-Object Name -Match '^(joint|board|negotiate|project|offline.board|scheduler).*\.test\.js$'
node --test @($files.FullName)
```

21 bakery tests, 141 passing across the 12 selected files, zero skipped or failed. Includes separate restart after each of five lost acknowledgements, expired lease during equip, conflicting edits, overlapping sites, false delivery and output, and interruption by free time. Tests register production board and negotiation modules with separate temporary memories and exercise the registered routine through a scheduler double. Mineflayer world calls and inventories are doubled, using the installed 1.21.6 recipe. No server, real disconnect, acceptance world, live data or deployment was used. Client window synchronization, reach geometry, scheduling alongside a running autonomous player and actual two-process gameplay remain unproven.

## Farm batches (v2, based on 8d15d6b)

Omit `farm` to keep v1. For v2 add `"farm": { "batches": 2, "canopy": true }` to both private proposals and review the new id. Choose 2 through 6 batches. Each loaf requires three new mature cuts, three replants, the measured barrel exchange, table craft and supplier inspection. The baker also visits the replanted row and checks the water and any roof before the last withdrawal. Intermediate checks leave the reservation open. The final plants remain in the world. The bounded run ends there. Starting a new project on occupied cells is deliberately refused.

Relative to the empty barrel cell at (x,y,z), the table is one block east. Allow a level, unobstructed approach from the south, with clear rows at z+1 through z+3. The three bare dirt or grass blocks lie at x through x+2, y-1, z+4. They need light and an existing water source at x+3, y-1, z+3. The optional open-sided shelter uses a stone or cobblestone backing at x through x+2, y+2, z+5. The supplier attaches two rows of glass at y+2 over the crops and aisle. Provide that backing before the run. The bots never collect materials from existing storage. Only approve a shared, unclaimed site and safe approach. Work zones and no-dig circles constrain the reserved cells. The movement goal is checked, the entire route is not fenced.

The supplier needs a barrel, a serviceable spare hoe, four or more spare seeds and six spare glass for the canopy. The baker needs a table. Keep space for drops and products, separate survival supplies and enough loaded time for random ticks. The hoe stays with its owner. Trade reserves and commitments reduce available stock. A spare seed and two empty slots are required before each cut. Bad seed luck, lost drops, a tool breaking, an occupied or trampled cell, another routine consuming stock or a partial transfer can stall work. Pause or cancel and reconcile ambiguous state. Approval alone does not prove ownership, or distinguish a later identical replacement.

The players use the host walking policy with digging, bridging, towers and parkour disabled. Each walk has a 160 physics tick budget, checks its own goal and confirms ground contact at the stand. An immature plant releases the hold and suppresses the farmer's routine for 600 world ticks. Free time, survival and cancellation gates still apply. Field intent and private counts survive a restart. Cutting requires observed age seven, then air and exactly one added wheat. Sowing requires one spent seed and a visible plant. No growth commands or time-based maturity inference. Recovery can retry pickup from an empty cut cell. A player cannot complete the absent partner's role.

### Standalone offline setup

Run with the actual fresh isolated campaign id and epoch. The first invocation prints the proposed footprint and id. After reviewing both, pass that id as the second argument to create a separate approved bundle.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/joint-bakery.js campaign:bakery:1
node tools/offline/joint-bakery.js campaign:bakery:1 j85c0947c789b7d437f4c
```

Each call creates a new temporary folder with a tick board, private state files and fixture.json. This is a setup generator. It does not start clients, modify the bed or register a scenario in bed.js. For a future trial the harness must stage the manifest in a disposable flat seed-7 survival world, apply only its source and backing before play, use the two specified starting positions and separate bags, then supply the generated state files **after** bot preparation and **before** launch. Use the bed's isolated offline names, environment and live-world guards, matching world id and board, memory and negotiation enabled. Ozo starts with five seeds for nine plantings. Neither client has wheat or bread. Keep normal random ticks and daylight. Record the actual revision, both server inventory traces, planted blocks, glass, board history, survival and free time. Interrupt one client after a deposit and resume with the same state. Verify six mature cuts, nine plantings, two crafts, three standing crops, an empty barrel and released holds. Record missed or incomplete runs.

### Evidence

Use the test commands above on the commit adding v2. The 45 joint tests and 166 selected tests passed with no skips. The deterministic field double advances observed ages one stage at a time and supplies two seeds per cut. It exercises the registered routine, real board, separate memories, recipe and Prismarine voxel raycaster. Movement, server updates, bags, drops, windows, scheduler and elapsed growth are simulated. The scenario generator is tested separately. No paid calls, real world seed execution, server, deployment or two-client trial. Natural yields and timing, client movement and pickup physics, autonomous scheduling, disconnections and real window synchronization remain unverified.
