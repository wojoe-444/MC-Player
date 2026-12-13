# Wood probe pre-slot audit (#569)

This is an independent review of the paired timber replay in #569 (`0eaa5ae`), done before the isolated Minecraft slot is spent on it. It covers code reading and synthetic checks only. No server, Minecraft, live or campaign data, real bed, held-out world or paid call was used. The evidence is in `test/autopilot.wood-probe-audit.test.js`. It runs unmodified production code: the real observer samples a walking bot every two seconds on a fake clock, the real world store saves and reopens, and the real picker gate (`choose`, then `G.step` for `wood` and `wood-stock`) reads what was stored. No leg or cost is written directly.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/autopilot.wood-probe-audit.test.js
```

The first nine checks preserve the default controls. The remaining checks exercise the opt-in timing change.

## Follow-up

The findings below describe #569. The current regression checks the original reverse estimate through the default map query and requires both timber steps to choose the faster forward walk through a direction-specific query. The one-hour wall clock and default observer timing are unchanged.

### A3 timing experiment

For a fresh offline campaign set `OFFLINE_WALK_TIMING=1` in the launching shell for training and both replay arms. The manifest records this setting. It requires the offline bench port and campaign identity. Unset it for the default behavior. Explicit observer configuration takes precedence.

Set `api.worldMemoryCfg.observer.slideIdleStart = true` when constructing the bot's memory, or pass `cfg: { slideIdleStart: true }` directly to `createObserver`. Only boolean true opts in. The observer keeps the latest stationary position and time until movement exceeds 0.4 blocks between samples. The sample that closes a leg immediately anchors the next one. A pause under six sampled seconds during travel still counts toward elapsed time. The 16-block net minimum, three-minute cap, picker gates and replay judge are unchanged.

The synthetic test saves and reopens the store before reading each trip. With 16 departure phases on the same two-second grid, all corrected walks were retained. True 12 and 6 second walks each measured exactly on four phases and two seconds high on twelve. True 4 second walks measured 4 or 6 seconds and true 5 second walks measured 6 or 8. The four-trip test weights equivalent phase pairs as in the original controls.

| True near / far seconds | Default switches out of 65,536 | Sliding start switches out of 65,536 |
| --- | ---: | ---: |
| 12 / 6 (saving) | 9,001 | 38,656 |
| 4 / 5 (slower alternative) | 9 | 0 |

These results apply to this grid and these routes. Sampling can include time on both sides of a walk. With irregular samples the test's six-second walk measured 8.1 seconds. Slow drift can be missed, and larger jitter can start a leg. Short work stops can still merge destinations. A changed route with the same endpoints pools with older trips, so the tested 12-to-20 second spread vetoes the switch. Death, stopping the opted-in observer and reopening memory discard unfinished walks.

This changes shared map evidence for resource and stock queries, forward-model return and hop estimates, timber selection, probe reports and preflight. Turning the option off affects future observations only. Inspect each saved `legs[]` entry's `slidingOk` (missing means zero) against `ok`. Equal positive counts mean all successes used sliding starts. A positive count below `ok` identifies mixed history, including when a later default run adds a success. Zero means no tagged successes. The pooled mean, extremes and latest timestamp cannot recover separate histories. Consumers still read the pooled cost. Use separate fresh synthetic stores for comparisons.

## Original verdict

Don't spend the slot on a checkpoint until a cheap preflight shows the checkpoint can produce a switch at all. As written, a normal development checkpoint will very likely return `no opportunity`. The design guarantees that result, but the report reads it as if no opportunity happened to arise. The replay can be launched and compared mechanically. The probe does not feed the picker, and the comparison guards hold. The problem is that the evidence the picker needs is unlikely to exist when the replay starts.

## Findings

| ID | Effect on the slot | What happens | Evidence |
| --- | --- | --- | --- |
| A1 | Blocks a later replay | Map legs carry the bot's wall-clock time (`brain/index.js:36`, `brain/memory/world/index.js:35`). The picker accepts only legs updated within the last hour (`brain/autopilot/wood-choice.js:53`). A campaign restore copies the store unchanged. A checkpoint more than about an hour older than the replay therefore has no usable leg, and the `on` arm cannot switch. The second arm of a pair starts one six-minute arm plus startup after the first (my estimate is about eight minutes). Near the edge of the window, only the first arm can switch, which biases results by arm order. `docs/WOOD-CHOICE.md` does not mention the window. | The real step switches at 52 minutes and keeps the nearest trunk at 61 minutes after a save and reopen, for both `wood` and `wood-stock`. |
| A2 | Little real signal on the dev arenas | Every development arena has eight oaks within 19 blocks of home, and no two trees are more than 27 blocks apart. A straight walk there takes about 7 s at most. The picker needs the nearest trunk's fastest walk to be at least 5 s slower than the alternative's slowest walk. The nearest trunk also needs two forward legs of at least 16 blocks net. Only the hills worlds (dev-03, 06, 09) have obstacles that could add 5 s. | `Fx.plan` grove distances for dev-01 to dev-04 (from home 4.5 to 19.2 blocks, at most 27.0 between trees) |
| A3 | Few real savings are accepted | A leg opens at the observer's last idle sample, up to 6 s before the bot leaves, and closes on a sample. A true 6 s walk is stored as 6 to 12 s and a true 12 s walk as 12 to 18 s. If the bot leaves in the 2 s after an idle leg closes, the reopened leg starts mid-walk. A walk only a little over 16 blocks then falls short of 16 blocks net and is not stored: that drops 4 of 16 departures on the slow 16-block walk and 2 of 16 on the 20-block walk. With the departure spread evenly over the observer's cycle, the #569 fixture's 6 s saving is accepted in 9,001 of 65,536 journeys (13.7%). The fixture itself opens every leg exactly at departure and switches every time. The gate does reject noise: on flat ground where the farther trunk is 1 s slower, 9 of 65,536 journeys switch. | Checks 1 to 3 (dwell from 8 to 15.5 s in half-second steps, full four-trip journeys; counting trip orders separately gives the same totals) |
| A4 | Hides real evidence | `travelCost` uses the leg in either direction with the most successful samples. A tie goes to the older leg (`brain/memory/world/model.js:191`). The picker needs the `walked` basis. Suppose the bot first reaches its treeless start from the grove. That reverse leg is stored first and grows with every return trip. Two perfect 6 s forward walks then stay hidden. A dropped forward walk (A3) has the same effect. | Checks 5 and 8: forward leg `ok` 2, range 6 to 6, basis `walked-reverse`. The real step keeps the nearer trunk. Starting from home instead, the same trips switch (checks 4 and 7). |
| A5 | Rare in ordinary play | The ordinary picker walks to the nearest visible log, so the farther trunk gets its walks only after nearer trunks are cut, banned, protected or out of sight. The nearer trunk must then stand again (for example, a replanted sapling regrows) while all of these legs are under an hour old. Every leg also needs 6 s idle at both ends and a start within 8 blocks of the decision position. Felling a trunk with an axe in under 6 s keeps the leg open into the next stop, so the stored time includes the work. The settlement scenario is refused (`tools/offline/bed.js:194`). Once a pickaxe exists, only `wood-stock` remains, which needs daylight and fewer than 48 plank-units or a route demand (`brain/autopilot/plan.js:298`). | Code reading. The probe's per-column `cost` records basis, samples, range and age, so a field run can confirm this afterwards. |
| A6 | Narrow pairing | `compare` requires the same float position (`origin`, `attempts[0].from`) and the same visible list in both arms (`tools/offline/lib/wood-probe.js:60`). This only holds if `wood-stock` is the first awarded step, nothing moves the bot before it, and the checkpoint position is within 8 blocks of the legs' start. Otherwise the result is `unmatched choice`. This is by design, but it narrows coverage further. | Code reading |
| A7 | Minor censoring | If the chosen trunk's connected group turns out to be restricted, `chopTree` drops the decision before the probe sees it (`brain/autopilot/skills.js:610-614`). A decided switch is then reported as `no opportunity`. | Code reading |

## What holds

- **Launch:** a campaign stores the world exactly as `validate` expects, so development worlds match. The arms skip the checkpoint save (`tools/offline/lib/runner.js:339`), so both can resume the same newest checkpoint. Run folders are timestamped, so a retried arm gets a fresh one. The daylight reset affects only the disposable copy.
- **Probe:** it is opt-in (campaign, bench port, flag), strips its own environment variable from ordinary bots, and gives the picker no input. Each step is closed on ok, fail, timeout, error and abort. Distance sums 3D move events, including respawn jumps, as the doc says. The selection mirrors the picker's columns, and each column's `cost` keeps the basis and age needed to diagnose A1 and A4 afterwards.
- **Comparison guards:** missing samples, unmatched starts, restarts and flag mismatches all fall back to `incomplete`, `unmatched` or `no opportunity` rather than a false claim.

## Smallest correction

Change no production code before the slot. Correct the protocol instead:

1. **Preflight without a game.** Before booking the slot, open the checkpoint's saved world memory read-only, with the planned launch time plus 15 minutes as its clock. From the checkpoint's saved player position, count forward legs that would pass the picker's leg gates: basis `walked`, at least two samples, no failures, range ratio at most 1.5 and age at most an hour. Do this for the trunks within 40 blocks. If fewer than two distinct trunk columns qualify, record the checkpoint as **no opportunity by construction** and don't spend the slot. Also report any forward leg hidden by a reverse leg (A4), so the masking is counted rather than silently lost.
2. **Launch the pair immediately after the checkpoint is saved.** Report each arm's leg ages from the probe's `cost.ageMs`, and keep alternating arm order across campaigns.
3. **Pick a hills development world** if a real saving is the goal (A2). Flat and meadow arenas cannot plausibly produce the 5 s gap.

Separate, reviewed production changes would raise coverage. None is needed for honest measurement:
- Let the picker ask for the forward leg only (A4).
- Age legs by play time, or by time since the checkpoint, rather than wall clock (A1).
- Keep sliding an unmoved leg's start to the latest idle sample, which removes the 0 to 6 s lead and the dropped walks (A3).

Each of these touches the shared map that the forward model also reads, so each needs its own trial.

## Transferable lesson (for `docs/guides/`)

An evaluator that reads stored experience must age it by the same clock that will run the evaluation. A replay from a frozen checkpoint keeps game time but not wall time. Any wall-clock freshness gate then silently turns "no evidence yet" into "no opportunity", and the arm that runs second loses more of its evidence. Check that the evidence can pass the gate at launch before spending the expensive run. Synthetic fixtures that write measurements at their ideal timing hide observer error. Drive the real observer with ordinary timing before trusting the gate's coverage. This applies to any project, not only Minecraft.
