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

Still unproven (also listed in the registry): whether the stage builds on a real server, whether the chests hold the stock at the start (no start-of-run probe yet), and
whether the bot retrieves anything at all.
