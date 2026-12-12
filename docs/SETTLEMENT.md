# Settlement v1 (#465)

This is a development trial for the isolated localhost bed, based on bded28a. It uses the [v2 bakery](JOINT-BAKERY.md) and the [campaign guards](OFFLINE-CAMPAIGN.md). It is absent from ordinary suites. Do not run with a game open or while another trial owns the bed.

## Field procedure

Use the checkout containing this commit with a prepared bed, Java 21 and the installed 1.21.6 dependencies. Create one fresh name. Save the printed proposal. Check its two private offers, positions, starting bags, terrain edits and exact site before approving.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_MODULES=$env:NODE_PATH
$env:MC_OFFLINE_VENDOR_MODULES='C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$rev = git rev-parse HEAD
$name = 'settlement-465-01'
$draft = node tools/offline/bed.js campaign create $name --scenario settlement-v1 --set legacy --bot 'ozo,smeo' --board --negotiate | ConvertFrom-Json
$draft | ConvertTo-Json -Depth 12
```

After approval use the same revision and proposal id for both segments. The first five minutes exercise initial negotiation and checkpointing. The second segment allows about seven more game days for normal growth. The bed refuses a stale epoch, changed scope or a config-change override. A reset needs a new review.

```powershell
$approval = $draft.proposal.id
node tools/offline/bed.js campaign run $name --commit $rev --approve-bakery $approval --bot-random-seed 465 --minutes 5
node tools/offline/bed.js campaign verify $name
node tools/offline/bed.js campaign run $name --commit $rev --approve-bakery $approval --bot-random-seed 465 --minutes 145
node tools/offline/bed.js campaign verify $name
node tools/offline/bed.js campaign status $name
```

Check the first result and verification before continuing. Stop early with `node tools/offline/bed.js campaign stop $name`. This records an intervention. To roll back, leave the campaign stopped and use another scenario. No live files or default suites need changing.

## What happens

* Flat seed 7, survival, normal random ticks and daylight, clear skies, no natural mobs. The runner checks source, backing, empty cells, protected chest, exact starts and distinct bags. Only the fresh segment grants items. Neither player starts with wheat, bread or iron. Five seeds have to support nine plantings.
* Smeo wants the sole hoe for a garden. Ozo needs it for the shared farm and will not trade tools. Ozo asks for an iron ingot. Neither has one and the chest at (4,64,-3) is private. The normal negotiators decide and record the answers. These are designed conflicts. A clean journal with no trade disputes says nothing about resolving a disputed delivery.
* Both autonomous planner-off profiles keep their own memories. The trial disables model-driven pilot, router, proposals and briefs. It replaces the continuous solo progression task with scheduled eating, personal work and the existing interests-enabled whimsy step. Safety and sleep routines remain. The stall alarm is paused during intentional waits for this fixture. Work yields before ticks 2000–9000. Each player can spend its own oak log on a two-stage craft selected by roaming or tidying interests, or abstain. The score never feeds the choice.
* Each role bids from its stock and preferences. The supervisor requests one restart of Ozo after seeing the first deposit receipt. Smeo can keep playing. This samples after deposit and may miss the window before withdrawal. The checkpoint preserves the board, both states, cumulative visit evidence, and intervention record. A resume verifies both bags, clock, terrain, memory and board before play. No restaging or automatic repair.

## Reading the result

The CLI exit code reports checkpoint success. Inspect the printed result path for the trial verdict. A fresh segment awaits resume. The resumed result includes per-player checks, shared checks and `settlement` with the site, ordered history, trade responses, statistics, private final inventories, blocked turns, leisure evidence and interventions. The run's board journal, player samples, settlement traces, flags, decisions, logs and manifest retain the evidence. Keep both run folders. Read the revision, profiles and bot seed from the manifest.

The judge requires six mature-cut receipts backed by supplier mining and pickup stats, nine seed uses, three standing plants on farmland, water, six glass blocks, both station blocks, a saved empty barrel, two matching exchanges with server barrel opens and two newly crafted loaves retained by the baker. It checks the private chest and hoe, each personal craft, travel, survival, multiple days of leisure choices, released reservations, one isolated restart and a verified campaign resume. Extra restarts, unexplained client counts and manual stops count against the intervention budget. Report incomplete runs as such. A missing statistic or unreadable trace can fail a check.

These are bounded proxies. The board is cooperative, client traces cannot prove every packet respected leisure, and samples can miss brief changes. The private chest is a single sentinel. Two batches with starter food do not establish self-sufficiency. The individual crafts are small and the roles have deliberately different equipment. This trial does not establish autonomous settlement planning or general dispute resolution.

## Offline evidence

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
$files = Get-ChildItem test -File | Where-Object Name -Match '^(joint|board|negotiate|scheduler|offline\.(agents|board|campaign|settlement)).*\.test\.js$'
node --test @($files.FullName)
```

182 selected tests passed, zero skipped. The runner test substitutes the server, accounts, saved-world boundary and process launch. A separate simulation uses two real schedulers, registered board and negotiation modules, promise stores, installed recipes and voxel traversal. It doubles movement, crop growth, inventory, crafting, windows, leisure and elapsed ticks. It rejects an in-process restart as field proof and tests the remaining checks with synthetic server evidence. A temporary CLI creation attempt was suspended by the live-world guard. No server, paid calls, held-out trial or deployment. Natural yields, real client startup, collision and pickup physics, windows, server stats, checkpoint timing and sustained play remain unverified.
