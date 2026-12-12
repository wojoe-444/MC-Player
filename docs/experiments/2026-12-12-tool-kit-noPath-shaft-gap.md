# The tool-kit `noPath` stall under a ladder gap (diagnosis and bound, 2026-12-12)

Follow-up to #445/#446 and `docs/experiments/2026-12-11-iron-shaft-flags-f98788f.md` (the third arm, `AUTOPILOT_MISSIONS=1` + `AUTOPILOT_RETRY=on`: "`tool-kit` ran 294 s with 12 `noPath`, `oscillating` high, 120 s idle").
Evidence read: only `~/.mc-player-offline/runs/iron-shaft-round-trip-20261212-032913/` (`steps.jsonl`, `flags.jsonl`, `samples.jsonl`, `bot-shared/ledger`, `bot-shared/registry.json`). Dev world `dev-01` only. No server was started, no held-out world used.

## What the artifacts show (confident)

Times are seconds on the run clock (`samples.jsonl` `t`; run start = 03:29:29.777 UTC).

| s | Evidence | Reading |
| --- | --- | --- |
| 340 | ledger: ladders placed at 8,49..60,3 while digging the shaft; registry: `bottom 8,49,3`, `end: ladder would not hang at y48`, `digging: true` | a ladder shaft with its wall at x+1 (9,y,3) |
| 398 | ledger: `d 9 53 3 stone` then `x 8 53 3 air` | the wall block behind the ladder at y53 was dug (the iron tunnel's work) and the **ladder at 8,53,3 popped**: a gap |
| 481.6 | `steps.jsonl`: step `tool-kit` starts at 9,48,23 (in the tunnel) | picked underground |
| 482-495 | samples: walks to the shaft foot, climbs 49.7 -> 52.5 | `goals.js` walks a surface step up the shaft first (`M.goSurface`); `LD.up` rides the ladder |
| 489-494 | ledger: `d 8 50 2`, `d 8 51 2`, `p 8 48 2 dirt`, `d 8 54 4` | `L.enterColumn` / `L.repair` working beside the column |
| **494-767** | samples: x 8.5, z 3.3-4.4, y 52.0-53.1 for ~270 s, `onGround` flipping, held `dirt` (stone_pickaxe before it). Ledger: **no dig and no place at all in this window** | hopping on one spot under the gap |
| 482 / 526 / 595 | `flags.jsonl`: `repeated_failure` high at 482 s; `oscillating` high at 526 s ("27 blocks in 30 s, extent 1.1, 20 reversals, 0 digs 0 places, goal 8,64,3, step tool-kit"); `idle` med at 610 s ("120 s ... step tool-kit"); `repeated_failure` text `12x noPath` | the goal 8,64,3 is the shaft entry, the `GoalNear(entry, 2)` that `goSurface` walks to |
| 767-768 | ledger: `p 9 53 3 cobblestone` then `p 8 53 3 ladder` | the gap is filled with **cobblestone** and the ladder hangs at once; the bot is out by 781 (y 63) |
| 775 | `steps.jsonl`: back to `iron` | the step's own work (crafting, 2 planks -> 2 sticks, a stone pickaxe) took the last seconds |

So the "tool-kit `noPath` loop" is **not** a loop of tool-kit's own table walk. The step never reached its work: it spent its whole 240 s time box (plus) in `M.goSurface`, below a missing ladder, hopping in the shaft column.

## What is inferred (plausible, not proven)

* **Why the time box did not stop it.** `M.goSurface` (plan.js) runs `LD.up` (about 45 s ride plus repair), then `S.goto(entry, {dig:false, ms:120000})` and then `S.goto(entry, {dig:true, ms:120000})`. Both calls left `escalate` at its default (true), and `S.goto` hands nav `maxMs = min(8 min, max(120 s, 4*ms))` = **480 s**. `S.goto` calls `S.check()` (the step's time box) only before and after the navigator returns, so a go-to started inside the box can run to its own limit. This matches the 270 s window and the held `dirt` (nav's escalation pillars with dirt) with zero placed blocks (the pillar has no free cell: the column is full of ladder, which the pathfinder treats as solid). The journal, nav trace and `LADDER` log lines that would show the exact calls were deleted with the bot folder (`--keep` not used).
* **Why `L.repair` did not close the gap.** It picks the **first** block type the bag lists from `cobblestone|cobbled_deepslate|dirt|stone` and tries only that one. The bag held 107 dirt and 118 cobblestone; the cell stayed open 270 s and a cobblestone fill closed it at 767 s. That fits "the first type (dirt) did not take, a later one did", but the artifacts do **not** show why a dirt fill would fail (no `PLACE_FAIL` log survived). Treat it as a hypothesis the new log line (`repair: wall cell ... still open after dirt`) can confirm or refute on the next run.
* **The 12 `noPath`.** The detector fired at 03:37:31.594, 0.26 s after the step started. The failures counted are the plain go-tos of the 5 minutes before it (the iron tunnel's, plus the first ones of `goSurface`); "last: :tool-kit" is only the step label current at that moment. Earlier text that said the step "ran 294 s with 12 noPath" over-reads the flag.
* **Why the step then kept going.** After `goSurface` returned `stuck` or failed, `goals.js` ran the step's own `run()` underground anyway (a table walk with no path), which is the noPath the step is named for.

## What is not known

* What the retry layer and mission layer did during the stall: none of their records survived. The same ladder gap would stall the baseline arm too; nothing here is evidence for or against `AUTOPILOT_RETRY` or `AUTOPILOT_MISSIONS`.
* Who dug `9,53,3` (the ledger names the job only as `autopilot`; `steps.jsonl` has the `iron` step running then). A shaft-wall guard in `S.digBlock` was **not** added: it needs a design choice (the iron tunnel legitimately passes the shaft) and is outside this fix.
* Why the fix at 767 happened when it did (a later `L.up`/`L.repair` call: the ride ended at the 40 s mark or the cooldown expired).
* One run, one seed, native randomness: the stall may not recur in the same form.

## Change (three files, none of `pursue.js`, the runner, chat or pilot)

1. `brain/autopilot/plan.js` `M.goSurface`
   * every fallback gets only what is left of the step's time box (`cap()`; at least 8 s, minus a 5 s margin) and a **hard `maxMs`**, so the escalating go-to can no longer run 480 s;
   * a ladder climb that just failed at this height (within 180 s, ±1.5 blocks) is recorded in `st.mine.upFail` and **not repeated** at once (it costs about 60 s and found nothing);
   * after a failed climb, an escalating go-to **from inside the ladder column** gets 40 s, and once it has failed at that spot it is not repeated within the same 180 s; the staircase dig (`M.surface`) and the forced reset stay in place, so the way out is the same set of ways, each bounded.
2. `brain/autopilot/goals.js` surface-step prelude: a step in `SURFACE` that is picked underground, whose way up failed (still no sky, still 10 blocks below home), is **handed back as a failed run** (cooldown grows through `G.fails`, the retry layer sees `fail`), instead of running its work from the mine. A time-box expiry on the way up ends the step the same way (`timeout`). Survival steps (`URGENT`) always run: the prerequisite and survival rules are unchanged.
3. `brain/autopilot/ladder.js` `L.repair`: a wall fill that does not make the wall cell solid tries the **next** block type the bag holds, and logs `repair: wall cell ... still open after <type>`.

Not changed: what the step needs (`need()`), the step budgets, retry/mission code, nav (`brain/nav`), the free-time slot, permissions (no new digging or placing rights: the repair places the same blocks it already did).

## Tests (exact)

Run with the main checkout's dependencies: `NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules node --test <file>`.

* `test/fix-step-tool-kit-nopath-shaft-gap.test.js` (4 tests; real `G.step()`, real tool-kit step, real `M.goSurface`, real ladder module, real `S.goto`/`S.check`; fake navigator and fake clock):
  1. tool-kit picked under a ladder gap: elapsed <= 240 s, no go-to longer than 120 s, the in-column escalating go-to <= 40 s, nothing crafted underground, the step failed once and is cooling, `M.surface` still tried. *Fails on `HEAD` (`step time budget used up`).*
  2. picked again a minute later: no second climb, no second escalating go-to, the staircase dig is tried again. *Fails on `HEAD`.*
  3. control: a climb that gets out lets the step craft its table. Passes before and after.
  4. control: a survival step (`night-home`) still runs when the way up failed. *Fails on `HEAD`* (the box threw out of it).
* `test/fix-ladder-repair-wall-fill-types.test.js` (3 tests; real `ladder.js`, fake world): dirt fill that does not take, then cobblestone and the ladder hangs *(fails on `HEAD`)*; a fill that takes stops there; an empty bag places nothing.
* Neighbours that still pass: `node scripts/run-tests.js` (all 274 files, 0 failed) on this branch.

## Still needed (evidence gaps)

1. One more `iron-shaft-round-trip` run (dev worlds only, `--keep` for navigation and ladder logs, since `decisions.json` retains only selected decision events) to see whether the 270 s window is gone and what the repair logs say about dirt.
2. A reproduction of "dirt fill does not take" against real block placement (server or the real prismarine world); the fake `placeAgainst` only proves the code tries the next type.
3. Verify the new tunnel guard at the registered shaft. It checks the actual wall cells at foot and head height, including a sideways approach. It does not cover unrelated navigation digs.
4. The pass criterion of the scenario (iron and a return within 15 min) is untouched by this change: the fixture bounds the fallback. The effect on actual gameplay is still unknown.

## The general lesson (for `docs/guides/hands-off-loop-guide.md`)

*A time box that is only checked between actions does not bound an action that carries its own, longer limit.* Pass every inner call the remaining budget, not its default. **Transferable.**
*A bounded retry needs memory of the failure it is bounding*: the second pick under the same gap repeated 60 s of the same ineffective climb until the failure was recorded where the next attempt could read it. **Transferable.**
*Do the prerequisite before the work, and if the prerequisite fails, hand back; do not run the work from the wrong place.* **Transferable.** The ladder, the shaft wall and the dirt-versus-cobblestone detail are Minecraft-specific.
