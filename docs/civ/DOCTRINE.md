# CIV development doctrine

Roadmap #725 builds a self-sustaining settlement, from the C1 chamber to post-dragon End logistics. This page holds the rules every CIV issue keeps. The
registry, [`capabilities.json`](capabilities.json), holds the state (issue #728). Check it with `node tools/civ/registry.js`, which prints the handoff and exits 1 if
the registry breaks a rule below. The rules are pinned by `test/civ.registry.test.js`.

## Track capabilities, not pull requests

Each capability has a status that records how far it has been **proven**:

| status | means | needs |
| --- | --- | --- |
| planned | nothing yet | - |
| provisional | built and checked offline at most | assumptions, or unit or simulation evidence |
| demonstrated | the bot did it in play | a passing played run (`offline-server` or `live`) |
| regressed | it broke after being demonstrated | a failing run on record |
| certified | the benefit holds | a bounded played run (runs and minutes stated) on **observed, unsupplied** stock, and nothing left to certify |

Rules:

1. **Missing evidence certifies nothing.** A status above provisional needs a played run on record. Unit tests and the stage simulator never lift a capability past provisional.
2. **Supplied inputs never certify.** A stocked fixture is fine for development. Certification needs a run where the stock was the world's own and was observed, not handed over.
   Certify after a bounded demonstration. Do not wait for warehouses to fill, and never reward hoarding.
3. **Never infer live inventory from a flag.** A capability records no stock (the validator rejects `inventory`, `stock`, `items`, `have`, `count` and `available`). Real
   gameplay reads the actual chests and bag every time.
4. **Report three things separately**: fixture assumptions (not evidence), executable evidence (what ran, where, with what result) and what certification still needs.
   `report()` and `markdown()` in `tools/civ/registry.js` keep them as three separate lists.
5. **Distinguish simulation, server verification and certification** in every pull request that touches a capability.
6. Fix safety, integrity and current acceptance blockers at once. After two failed noncritical repairs, reassess the approach. Defer unrelated edge cases and optimisations.
7. No automatic deployment or guard changes from CIV work.

## Stocked fixtures (issue #729)

[`tools/offline/lib/c1-chamber.js`](../../tools/offline/lib/c1-chamber.js) is the reusable C1 chamber. It is an underground room with two beds, a laddered shaft to the surface,
a table, a furnace, three stocked chests and an empty delivery chest at the shaft top. It is shaped like a scenario. `lib/fixture.js` plans it, the curriculum's simulator
proves its blocks without a server, and `bed.js run --scenarios c1-chamber` runs it. Only an explicit name selects it: it never joins a default suite or the fixer's `forOrder`.

- **Two separate ledgers.** The starting bag (`items`) and the chest stock (`c1.stock`) are declared and reported apart. Nothing the bot started with counts as retrieved.
- **Retrieval must actually happen.** A retrieval needs two observations: an end probe shows the chest lost the item, and the bag sampled above its starting count.
  Transport needs that retrieved item seen on the surface, or in the delivery chest.
- **Unobserved is not zero.** A missing or failed probe makes the item `unobserved`, and the judge fails the "stock observed" check.
- **Repeatable reset.** `build()` always starts with `reset()`: it empties the containers, removes dropped items and clears the room. Building the stage again is a reset.
- **No production resource injection.** These commands run only on the offline bed's own server, never in Walter's world.

- **The start is observed, not declared (issue #730 follow-up).** Before the bot process starts, the runner reads every end probe (stock and delivery chests, built blocks).
  After the kit is given, with the world still frozen, it reads the bag, every probe again and the bag again, and keeps the raw answers as `startObservation` in `result.json`.
  The shadow reward takes its starts only from there. The judge's retrieval check still compares the end probes with the declared stock, so no verdict changed.

Still unproven (also listed in the registry): whether the stage builds on a real server, whether the start probes answer as the mock does on a real 1.21.6 server, and
whether the bot retrieves anything at all.

## Shadow rewards (issue #730)

[`tools/civ/shadow-reward.js`](../../tools/civ/shadow-reward.js) scores a civilization episode in **shadow mode**: the score is printed beside a run and changes nothing.
It never changes a check, a pass, an outcome, a verdict, a cache entry or this registry, nothing reads it during play, and it never promotes or certifies anything.
`node tools/civ/shadow-offline.js run <runDir>` scores a finished C1 run from the bed's own files (read-only); `node tools/civ/shadow-offline.js examine` runs the paired examinations.

- **Independent evidence only.** World probes, the saved world, server samples, server counters and the harness's own log count. A bot's claims (board, chat, its logs) are set beside
  the observation as consistent, contradicted or unverified, and never credited. An "observation" from a bot's own source is rejected and leaves that place unobserved.
- **Net production, not stock.** The gain is the settlement's pooled holdings at the end minus at the start, minus anything handed in during the run. Hoarding, transfer loops and
  a second bot's bag net to zero. A gain is credited only as far as the server's creation counters (crafted, or mined less placed) explain it.
- **Supplied inputs are provisional.** Fixture stock observed at the start, gifts and stock assumed but never observed are their own ledger. A place unobserved at the start leaves the
  run unscored; the figure computed from assumed stock is printed as `provisional` and is never compared.
- **Downstream outputs are measured whatever fed them.** Bread from supplied wheat is output. Consumed valued inputs are charged at their value whether supplied or earned.
- **Losses are never capped and always cost.** Saturation caps gains per item only. Depletion of renewable sources, infrastructure lost or mined (break and replace still costs) and
  every death are charged in full. Only when a server sample independently classifies all deaths as remote and low-loss
  (`remoteLowLoss` equals the observed death count) with no infrastructure damage can the shadow ranking ignore the generic
  `deaths` failure. Other safety failures always gate. C1 does not yet collect this classification. The original verdict stands.
- **Malformed or missing is unobserved, never zero.** A supplied entry with an unreadable count leaves its item unscored (an unreadable item, every item); a built-block kind missing
  from an observation that is not `complete` leaves infrastructure unscored.
- **An action and its reverse earn nothing.** Placed-and-mined blocks cancel. A crop is placed by its seed item, so crops planted during the run cancel crops broken. A portable
  table or furnace (`portable`) offsets the blocks of it mined by those placed during the run, so picking up the bot's own table is not destruction; a chest broken and replaced still costs.
- **A crop earns its full yield only with independent maturity evidence:** world probes counting ripe crops of that kind (`sources[block].start.mature` and `end.mature`) and
  seeing them go. Without it, a broken crop earns only what a young one drops. That is deliberate: a harvest-and-replant looks the same on the counters as hidden stock planted and
  broken young, so it is not credited until a probe can tell them apart.

Known limits of these rules (each errs toward less credit or a missed charge): a pre-existing table broken and set down elsewhere costs only its net loss; crops planted and grown
ripe within the run earn only the young drop; `used` of carrots and potatoes also counts eating them, and of seeds feeding animals, which is subtracted as if planted; and creation
is bounded by the most a block can drop, so that slack of hidden stock can still ride beside a real harvest. No probe of ripe crops exists in any fixture yet, and C1 has no crops.

Each rule has a paired examination (an honest and a gamed episode) in [`tools/civ/shadow-examinations.js`](../../tools/civ/shadow-examinations.js). They are hand-written and synthetic:
they test the reward's rules, not any bot. Promotion needs an adversarial review and held-out completion evidence.

**C1 starts are observed before the bot acts.** `lib/c1-chamber.js` `observeStart` is called twice by `lib/runner.js`: before any bot process starts, and at release (kit given,
world frozen, clock not started) as bag, probes, bag. `startEvidence` parses it, and `shadow-offline.js` uses it as the start of every chest, the delivery chest, the
built blocks and the bag. It fails closed:

- A read missed at either moment (an error, a refused command, an unparseable bag) leaves that item, kind or bag unobserved, and the run unscored. It is never zero.
- Any read that differs between the two moments means something moved inside the window, so the whole start is refused, not just that item.
- No record (runs from before this change, resumed campaign segments), a different schema, a fixture that was not verified or a run that did not finish leave every start unobserved.
- The declared stock and kit are never an observation. They stay `assumedStart` and feed only the provisional figure. The built-block start no longer comes from the fixture's
  declared counts (`Fx.verify` checks only "at least" those), but from the same cell probes as the end.

Assumptions: the probes and the bag read answer on a real 1.21.6 server as they do in the mock (unverified on a server). `Inventory` holds the main slots only, so an item in the
off-hand or armour (`equipment` in 1.21.5+) is outside both the start and the end bag. A frozen world still lets a joined bot act, which is why the window is read twice.
Adding the hook changed `lib/runner.js`, so the bed's VERSION, and with it every cached run key, changed once. No check, verdict or default suite changed.
