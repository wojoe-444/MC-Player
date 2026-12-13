# Review: settlement-v1 liveness after the supplier restart (offline)

**Audited revision:** main at `995bc3d`. **Question:** after the scheduled restart of Ozo, can an ordinary Ozo and Smeo keep harvesting, replanting, handing over and baking, with wheat conserved? **Method:** I traced the path by reading. Then I drove the production bakery, field, station, plan, board, negotiation and memory code through synthetic events in [`test/offline.audit-settlement-liveness.test.js`](../test/offline.audit-settlement-liveness.test.js). **Not done:** no server, bed, Minecraft, active or saved runs, campaign, live or held-out data, paid calls, schedules or process control. Production code, judges and existing tests are unchanged. The results show how the code reacts to the events I made up. They do not show how often those events happen in play.

## Follow-up after the audit

The original findings below describe 995bc3d. The replant now refreshes an increased seed count only while the inspected plot is still empty. After placement, it accepts a one-seed debit observed on the equipped slot together with a visible wheat crop. The private action record preserves this confirmation before posting the receipt. A debit on another slot cannot substitute for it. The original net bag check remains available.

The two interrupted pickup cases are mandatory regressions. The later pickup test emits a separate inventory update for consumption. A coalesced update that hides the debit, or a crash before the confirmation is saved, can still leave this action unresolved. The bot will not claim credit just because wheat appeared. No Minecraft measurement establishes how often these packet sequences occur. The independent server checks are unchanged.

## Original verdict

| Question | Answer |
| --- | --- |
| Live after the scheduled restart? | **Yes in the double.** Every later world action (14 of them) was followed by a hard process death before its receipt. Both batches still finished. No action was repeated, and the wheat ledger closed. |
| Live through a segment stop at any point? | **Yes in the double.** A death after each of the 24 setup and batch-one world actions resumed the action without repeating it. |
| Sparse drops | **Held.** At age 7, vanilla wheat drops at least one seed. With exactly one per cut, Ozo keeps 2 seeds and never starves a replant. |
| Full inventories | **Held for Ozo:** a mature cut waits, with no dig and no hold, and resumes when space returns. Smeo's take has no space precheck. Checked by reading only (below). |
| Missed idle windows | **Delays only.** Nothing is lost when a window or turn is missed. The windows cost about 5 points of completion probability (L7). |
| Gameplay blocker found | **One reproducible stall (L5):** the tracked item changes after the replant's before-image, and the supplier then stays blocked permanently. Its field likelihood is low and unmeasured. |
| Largest practical risk | **Time, not code (L7, model only):** about an 80% chance that both batches finish within the 145-minute segment. |

## Path traced

The runner prepares each client, unfreezes the world and writes `settlement-ready`. Then `restartOnce` asks the supervisor to kill and restart Ozo once, when the journal holds `ozo/<id>.deposit` (`tools/offline/lib/settlement.js`). `brain/joint/settlement.js` adds eat, whimsy, ask and personal routines. It also limits work to time of day below 1900 or between 9000 and 11400. The bakery routine is idle-only at priority 10 (`brain/joint/bakery.js:175`). Each turn replays the receipts in journal order and finds the first missing phase. Only the owner of that phase takes a 400-tick hold, walks, acts and posts the receipt. The phase order (`brain/joint/plan.js` `phases`) covers the barrel, table, six roof blocks, three tills and sowings, and per batch three cut and replant pairs, then deposit, take, bake and check. The second batch adds Smeo's survey and ends with an inspection. Field work (`brain/joint/farm.js`) and station work (`brain/joint/actions.js`) save a private before-image, post `start.<phase>` and act. A retry after a crash compares the world and the bag against that image.

After the scheduled restart nothing in memory is needed. The receipts, the `start.*` facts and the private before-images are on disk. Ozo is idle when it is killed, because the deposit turn has already released its hold. `revisit` resets to 0, which only causes one early growth check.

## Findings

| Id | Claim tested | Status | Evidence |
| --- | --- | --- | --- |
| L1 | The restarted supplier carries on with check, cuts, replants, deposit and inspection, and the baker keeps taking and baking | **Held** | `CONTROL a death after every world action after the scheduled restart ...` |
| L2 | A death between a world action and its board write is neither lost nor repeated | **Held** | The same test (14 deaths) plus `CONTROL a death after every setup and batch-one world action ...` (24 deaths). Every action count matches a clean run. Bags and barrel total 0 wheat, Smeo has 2 bread, no holds remain and the journal is intact. |
| L3 | Sparse drops starve a replant | **Held** | Both controls keep only one seed per cut. Ozo ends with 5 − 9 + 6 = 2 seeds. A cut needs one spare seed (`farm.js:106`). Zero seeds per cut would stall the third cut, but vanilla never drops zero at age 7. |
| L4 | A full bag loses a drop or blocks forever | **Held for Ozo, by reading for Smeo** | `CONTROL a mature cut waits for bag space ...`: with one free slot the cut refuses before digging and holds nothing, and it finishes once space returns. Smeo's take (`actions.js:116-133`) does not check space. A single 3-wheat stack moves all or nothing, so a full bag means blocked turns that recover. A partial move would need manual reconciliation (already documented). Smeo's starting bag uses 3 of 36 slots. |
| L5 | An unrelated change to the tracked count during an action | **Gap: permanent stall** | `GAP ... while equipping` and `GAP ... after placing` (todo) |
| L6 | Missed idle windows lose state or work | **Held, by reading and model** | The whimsy slot (2000–9000) and work windows do not overlap. A whimsy run of up to 150 s can use up the afternoon window, but never the next morning's. Growth waits use a 600-tick revisit without a hold. A turn cut off at a window edge resumes from its before-image. |
| L7 | 145 minutes is enough for two batches | **Uncertain (model)** | See the time budget section below |
| L8 | The partner's chat counts as owner chat in the offline bed | **By reading, low impact** | See L8 below |

### L5. A late gain of the tracked item stalls the supplier permanently

The replant saves `{ count: seeds }` (`farm.js:128-131`) and posts `start.replant.i.n`. Then it equips and places. Every check after that point demands exact equality with the saved count, and nothing ever takes a new before-image:

* If a seed arrives after the before-image and before placement, the turn fails with `field equipment changed` (`farm.js:157`). Every later turn fails with `field inventory changed` (`farm.js:139`).
* If the seed arrives after placement, the turn fails with `field result unconfirmed` (`farm.js:162`). Every later turn fails with `occupied plot` (`farm.js:108`), because the count is back to the saved value and the cell is planted.

The cut tracks only wheat, so stray seeds from a cut are picked up harmlessly then. The window is only the few ticks of the replant's own equip, place and poll, or the downtime of a crash inside it. That needs a seed item that came into pickup range just then, such as one that bounced away from the collect path or was still drifting. I have not measured this, and I estimate it is uncommon. The consequence is total: every later turn spends a hold and a release on the board, and the supplier gives no field progress for the rest of the run. The judge would then report an incomplete settlement.

The same exact-equality pattern also guards glass (roof), wheat (cut, deposit, take) and bread (bake). For those, I did not find a source of an unrelated gain in this fixture. Repair ideas, untested: take the before-image again when the cell shows no effect yet (still air and no placement sent). Or credit item pickups observed since the before-image, for example from `playerCollect` events of the bot itself, before comparing. Either change is for production code and outside this review.

### L7. Time budget (model, not measured)

`SETTLEMENT.md` says the second segment "allows about seven more game days". I modelled vanilla 1.21 growth:
* A random tick reaches each block with probability 3/4096 per tick.
* A crop then advances with probability 1/(⌊25/f⌋+1). For a hydrated row of three along x, that is 1/5 at the centre and 1/6 at the ends.
* Growth continues at night under open sky.

The model also applies:
* the work windows (morning below 1900, afternoon 9000–11400),
* the 600-tick revisit,
* sequential cells,
* 100 or 200 ticks per turn,
* five board turns per batch,
* a segment-two end of 6100 + 145 × 1200 ticks.

| Sowing finished at tick | P(both batches) | Minutes needed for 90% / 95% |
| --- | --- | --- |
| ~10 500 (day 0 afternoon, as the retest's pace suggests) | 0.80–0.82 | 163 / 177 |
| ~25 500 (slips to day 1 morning) | 0.63–0.66 | 177 / 184 |

The first batch finished in more than 99.8% of trials. Without work windows the first row rises to about 0.85. The model ignores the restart downtime (about 30 s), the hydration delay on fresh farmland, simulation distance during outings and any real blocked turns. It is an estimate, not evidence.

```js
// node growth.js  (20 000 trials; values above)
const P = [1/6, 1/5, 1/6].map(q => q * 3 / 4096)
const geo = p => Math.ceil(Math.log(1 - Math.random()) / Math.log(1 - p))
const ripeIn = i => { let t = 0; for (let s = 0; s < 7; s++) t += geo(P[i]); return t }
const work = t => (d => d < 1900 || (d > 9000 && d < 11400))(t % 24000)
const next = t => { while (!work(t)) t += 100; return t }
function trial(end, sow, turn = 100) {
  let t = sow; const ripe = [0, 1, 2].map(i => sow + ripeIn(i))
  for (let b = 0; b < 2; b++) {
    for (let i = 0; i < 3; i++) {
      t = next(t); while (t < ripe[i]) t = next(t + 600)
      t += turn; t = next(t) + turn; ripe[i] = t + ripeIn(i)
    }
    for (let k = 0; k < (b ? 5 : 4); k++) t = next(t) + turn
  }
  return t <= end
}
```

### L8. Partner chat counts as owner chat in the offline bed (by reading)

`join.js:848` ignores chat from `OzoGo444` and `Smeo444` only. Offline clients are `OzoOffline` and `SmeoOffline`. Negotiation lines address the partner as `Ozo, ...` or `Smeo, ...` (`brain/negotiate/index.js:33`), so `addressedToMe` accepts them. Each partner line then goes through `route()`, which calls `scheduler.noteTalk()`. Idle-only work, including the bakery turn, waits `idleAfterMs`: 15 s by default (`brain/index.js:52`), unless a saved scheduler value overrides it. An unmatched line may also make Ozo reply "Got it, one moment.", which is against the rule that the two bots never answer each other. In settlement v1 the negotiation lines are a handful per run (asks, refusals, re-asks), so the liveness cost is small. I did not execute this or read any logs to confirm it.

### Limits already documented and not retested here

A despawned or unreachable wheat drop still stalls the cut permanently (`lost drop cannot be credited ...` in `joint.bakery.test.js` covers the reachable case). The same applies to a trampled or occupied cell, a broken hoe, a partial barrel transfer, and a movement policy other than the host walking policy (`farm.js` `approach`). The settlement whimsy restores the policy in `finally`. Other movers that might leave a different `Movements` object were not traced to the end.

## What the double does not show

A death means no further board writes from that process, and its hold is left to expire. The dropped item and the player position persist across the restart. Pickup happens only through the collect walk, with no automatic pickup by the server. Bags update at once. The scheduler is always idle, and this harness does not install the settlement window wrapper. `offline.settlement.test.js` covers that wrapper and the in-process restart. Natural drop scatter, pickup ranges, window synchronisation, packet timing, real kills and growth time remain unverified.

## Reproduce

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/offline.audit-settlement-liveness.test.js
```

Expected on `995bc3d`: 5 tests, 3 pass and 2 `# TODO` (the GAP tests assert the desired recovery and currently fail without failing the run). The run takes about 5 s on a quiet machine. With `joint.bakery`, `offline.settlement` and `offline.audit-cooperation-learning` run serially (`--test-concurrency=1`): 67 tests, 65 pass, 2 todo, 0 fail. When L5 is fixed, the GAP tests should pass. Drop their `todo` mark then.

## What transfers beyond Minecraft

* **An exact before-image with no way to take it again turns any concurrent gain into a permanent stall.** Compare only what the action can change, or account for gains you can observe, and give the retry a way to re-observe when the world shows no effect yet. This applies to any crash-safe action that verifies itself by inventory or balance deltas.
* **Kill after every side effect, not once.** One run with a death after each world action covers every crash window once and costs about as much as a clean run. A single scheduled restart samples only the quietest moment (here, just after a receipt).
* **Budget the clock from the environment's real rates before a long trial.** A process gated on a stochastic environment (growth, queues, external jobs) can fail on time with correct code. A small model gives the minutes needed for a chosen confidence.
* **Identity filters copied from production miss test identities.** A filter keyed to live account names let the test accounts' partner chat through as owner input.
