# A lightweight forward model: compare feasible plans before the bot starts one (issue #455, roadmap #439 R3)

When pursue.js needs ore, it starts a branch tunnel. The bot may also remember a mine it has been to, or an own chest that holds the item. Nothing weighed those against the tunnel.
The forward model prices the few options that are actually allowed, with the estimates the bot has measured itself, and says which wins and why. It is **opt-in, bounded and reversible**.
With it off, `pursue.js` runs exactly what it ran before (the existing pursue tests pass unchanged, and nothing is read, held or written).

## Files

| File | What it is |
| --- | --- |
| `brain/autopilot/forward.js` | Pure core: `decide(facts, deps, cfg)`. No bot, no clock, no files. Screens, prices, fits and ranks. |
| `brain/autopilot/forwardledger.js` | Forecast against outcome: `open` / `close`, error per forecast, a bias per kind (shrunk toward 1), site cooling, probe counts. Bounded (60 entries, 24 cooled sites). |
| `brain/autopilot/forwards.js` | Runtime: the mode switch, building the facts from world memory, `S.learn`, `api.nav.travel` and the step deadline, the trace, the checkpoint. |
| `brain/autopilot/pursue.js` | One call site (`FW.consider`) in the ore branch and `followForward`; `FW.sweep()` when the step ends. |
| `brain/autopilot/plan.js` | Clears the three new modules from `require.cache` on hot reload. |
| `brain/state/autopilot-forward.json` | The ledger, tagged with world and player. Memory only when there is no identity. Not committed. |
| `test/forward.*.test.js`, `test/forward.helpers.js`, `test/forward.pursue.helpers.js`, `test/forward.fixtures.js` | The evidence (below). |

Not touched: `tools/offline`, `brain/pilot`, chat, `brain/skilllearn`, `brain/nav`, `brain/memory`, `brain/skillcontract`. The runtime only reads what those already expose.

## Switching it on and off

* `AUTOPILOT_FORWARD=on|shadow|off` (or `1`), or empty files `brain/state/forward-on` / `forward-shadow`. Default `off`.
* `shadow`: decides, traces and opens ledger entries, **never changes what the bot does**. This is the way to collect evidence on an offline bed before turning it on.
* Off wins: `AUTOPILOT_FORWARD=0|off` or a file `brain/state/forward-off`. Takes effect within two seconds, no restart.
* Fail-open: an exception inside the layer is swallowed and the default runs; three consecutive faults trip it off for the session.

## The pipeline

1. **SCREEN (rules first, no scores).** Candidates come from world memory: up to 3 remembered mines and 2 stocks (inputs cut to 12). A candidate is eliminated, with a recorded reason, when it is forbidden
   or `ask` access, a private chest, in a no-dig area, beside lava or another hazard, depleted, cooling after a failed visit, short of room, or when the skill's own preflight fails. This reuses `skilllearn/rules.gate`.
   An eliminated candidate is **never priced** (a test counts the estimator calls).
2. **PRICE the survivors.** Walk time: verified route > walked history > learned walk > a straight-line guess, each with its basis. Work: `S.learn.estimate` (cautious ends `successLow`, `msHigh`, `yieldFracLow`).
   The default (a branch) is priced from the learner's default estimate corrected by the ledger's measured bias, because the learner cannot see tunnels.
3. **FIT.** The cautious time plus a margin must fit the deadline (the step budget, daylight when above ground); food, torches and slots keep their reserves.
4. **RANK** singles and chains of up to two legs by cautious units per minute. Only the first leg of a chain runs; the next pick replans (receding horizon).

Bounds: 12 inputs, 3 sites, 2 stocks, 24 plans, 48 estimator calls, at most 5 route lookups. `decide` returns the `budget` it used (a test checks it, and that 80 candidates decide in well under a second).

## When it changes the choice

The default is kept unless the winner (a) rests on evidence (the memory's belief is at least 0.35, and the walk or the work is measured, or it is a one-time bounded *probe*) and (b) beats the default by 1.25x.
Otherwise the advice is `default` or `no-preference`. If the default does not fit (deadline, reserve) the best survivor runs, or `defer` when nothing fits. "Not worth the time" counts as a verdict only after the branch has
a track record of at least two ledger entries; without one the default is kept. The bot keeps its autonomy: the default picker and its order stand under uncertainty, and the free-time slot is not touched.

**Retrieval** only comes from containers world memory marks `free` (the bot's own), fetched with `S.fetch(..., { allowed: true, shared: false })`. A private chest is forbidden; an unknown owner or `ask` is eliminated.
**No permission is granted, requested or inferred anywhere in this layer.**

## What the trace and ledger record

Each decision writes a trace record with the winner, the runner-up, up to 4 ranked and 4 eliminated candidates with their reasons, and the basis `${mode}-${advice}`. `X.last` keeps the same for the eval channel.
Each forecast opened in `on` or `shadow` mode is closed with the measured units and time. The ledger keeps the error (units capped at what was asked, time symmetric), whether the actual fell under the cautious
forecast, a bias for the branch (applied to the next branch forecast), and cooling for a site that gave nothing (reopened when the site is seen again).

## Evidence (all synthetic; `node test/forward.fixtures.js` prints these tables)

Table 1, one remembered mine, `decide()` on synthetic facts (score in cautious units per minute):

| situation | advice | choice | best | default |
| --- | --- | --- | --- | --- |
| baseline: walked and gathered at before | change | revisit > branch | 0.64 | 0.37 |
| depleted: the memory saw the vein gone | default | branch | 0.37 | 0.37 |
| low confidence: stale lead (belief 0.2) | default | branch | 0.37 | 0.37 |
| deadline: 4 minutes left / 3 minutes left | default / defer | branch / defer | 0.37 / - | 0.37 / - |
| travel cost: walk now takes 7 minutes | default | branch | 0.37 | 0.37 |
| travel cost: a verified route covers it in 56 s | change | revisit > branch | 0.54 | 0.37 |
| reserve: 10 torches (tunnel needs 8, keeps 4) | default-unfit | revisit | 0.51 | - |
| rules: no-dig area / lava beside the vein / a chest not ours | default | branch | 0.37 | 0.37 |

So a changed choice is shown after **depletion, low confidence, a deadline and a changed travel cost**, and each carries its recorded reason.

Table 2, 40 seeded episodes per world, paired with the default (always branch), invented worlds:

| world | default min/ore | forward min/ore | ore (default / forward) | legs branch / revisit / defer | forecast error first 10 -> last 10 |
| --- | --- | --- | --- | --- | --- |
| memory is right, cold | 1.95 | 1.95 | 173 / 173 | 117 / 0 / 0 | 0.28 -> 0.28 |
| memory is right, warm | 1.95 | 1.62 | 173 / 162 | 75 / 37 / 0 | 0.28 -> 0.29 |
| memory is stale, cold | 1.95 | 1.95 | 173 / 173 | 117 / 0 / 0 | 0.28 -> 0.28 |
| memory is stale, warm | 1.95 | 1.60 | 173 / 169 | 81 / 16 / 0 | 0.35 -> 0.28 |
| rich tunnels, far mines, cold | 0.45 | 0.45 | 205 / 205 | 59 / 0 / 0 | 0.18 -> 0.14 |
| rich tunnels, far mines, warm | 0.45 | **0.56 (worse)** | 205 / 200 | 51 / 8 / 0 | 0.33 -> 0.16 |

Reading: with nothing measured it plays exactly like the default (cold rows are identical). With measurements it saves time when the memory is right or half stale. **Where the tunnel is already good and mines are far,
it is worse (0.56 vs 0.45 minutes per ore):** it makes 8 revisits while it is still learning that. The regret is bounded, and a test pins both facts.

## Tests

`node --test test/forward.core.test.js test/forward.pursue.test.js test/forward.fixtures.test.js` (35 tests, no server, no network, no live state, fake clock): the pipeline and its bounds; rules veto before scores;
each of the four changes; the probe is allowed once; cold start never defers; the ledger; the real `pursue.js` with real world memory, real learner and real travel network and stub skills (off = identical,
shadow = decides but runs the default, on = revisit / retrieve / defer, faults fail open, a private chest is never opened). The existing pursue, skilllearn, travel, world-memory and autopilot tests pass with the layer present, and
`node scripts/run-tests.js` passes in full (274 files).

## Limitations, said plainly

* **Not run on the offline bed or a live world.** The fixtures are made-up worlds: they show that the mechanism reacts to what it measures and explains itself, **not** that it plays better on a real map.
* Only ore sources (remembered mines, own chests) are compared. Mobs, plants and crafting are not.
* The learner cannot see tunnels, so the branch is the default estimate times a ledger bias. Terrain probing is coarse.
* It is evidence-starved by design: cold means default, and a probe is the only way to start a record. Cautious scoring prefers measured options; the rich-tunnel row shows the cost.
* Only the first leg of a chain runs. The deadline is an approximation from the step budget and daylight.
* In shadow mode the counterfactual outcome is unknown, so a shadow forecast is compared with what the *default* actually produced, not with what the change would have produced.
* The #444 mission layer is not wired to the model.
* Rollout order: fixtures (done) -> shadow on an isolated bed (not done) -> paired on/off trials (not done) -> on.

The runner records AUTOPILOT_FORWARD in its cache key. Retrieval requires self ownership, free access and a private-chest check. The bot checks again after walking and declines a withdrawal if the remembered stock is missing, stale or insufficient. Branch yield is recorded before crafting can consume the haul.
