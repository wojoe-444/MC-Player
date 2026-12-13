# Audit: core survival while mining for iron (2026-12-13)

## Follow-up to #627

The autonomous iron step now turns back below 12 health with hunger below 18 and no meal its own eat skill can use. Raw meat and reserved golden carrots do not qualify. The check applies during digging and before another branch or extension. A quiet tunnel stays open. An active threat still gets a defensive response. Ladder work preserves the last confirmed rung.

Plain mining uses the existing surface route. Expeditions use the existing ladder and home checks. Loaded returns keep their shipment checkpoint and earn credit only through verified smelting. The tunnel and descent checks are opt-in for iron. Chat mining and mission priorities are unchanged.

Both original failures are mandatory regressions in [the survival fixtures](../test/audit-iron-injured-no-food.test.js). [Round-trip fixtures](../test/fix-flag-custom-shaft-round-trip.test.js) cover a hit between branches, interrupted delivery and injury during shaft extension. These are offline decisions with simulated movement and inventory. They cannot establish live climb success, regeneration timing or survival rates.

Verification passed all 263 tests across 18 files with no skips. To repeat in PowerShell with dependencies available, run

```powershell
$files = Get-ChildItem test -File | Where-Object { $_.Name -match '(iron|shaft|autopilot.mission|ladder).*test.js$' }
node --test --test-concurrency=1 $files.FullName
```

## Original observations before the fix

Review sub-agent audit, code reading plus small fixtures. Nothing in production was changed. No server, bed, live state or held-out data was used, because an iron trial was running at the same time.
Fixtures: [`test/audit-iron-injured-no-food.test.js`](../test/audit-iron-injured-no-food.test.js) (5 tests, all pass against the current code; the two `known defect` tests pin the defective answer and should be flipped when it is fixed).

## What was traced

- **Who eats.** Four eaters can run during an iron step: `farm.js` (food bar 14 or lower, every 4 s), the auto-eat plugin `brain/plugins` (food bar under 15 or health under 14, paused with a hostile within 5), the safety module (`brain/safety/runtime.js`, only while its SAFETY task runs) and the autopilot's own `eat` step and `S.eat` (bar 14 or lower, or hurt under 14 with the bar under 18). With **food in the bag** an injured bot eats within seconds and natural regeneration works. That is the only case the existing iron-step rigs cover (see "Why tests missed it").
- **Safety hold.** `nextRecovering` latches at or below `minFightHealth` (9.5 by default; 8 to 11 after death tuning) and releases at 14. While latched, the non-preemptible SAFETY task preempts the autopilot for up to 120 s, then lets it run for a 120 s cooldown. It cannot find food. It eats only what is in the bag.
- **The iron step** (`brain/autopilot/plan.js`, `id: 'iron'`). `need()` requires at least 6 food points in the bag (raw meat counts double) but has no health term. Inside `run()` the decisions are:
  - the shaft-ore gather: `stopWhen` includes `bot.food <= 8 || bot.health < 12` (trip only);
  - **the tunnel** `stop`: `trip?.cargo || reserve() || freeSlots <= 4 || torch < 4 || bot.food <= 8 || dusk`. **No health term.**
  - the second branch: needs `bot.food > 8 && bot.health >= 14`;
  - **after the tunnel** (`goSurface`): `freeSlots <= 4 || torch < 4 || bot.food <= 8 || (plain step: iron >= 24 or gear)`. **No health term.**
- **The tunnel** (`brain/autopilot/mining.js` `M.tunnel`): it calls `M.defend` before every cell while `health < 12`. With no hostile, `defend` acts only below 10 hp. It then seals the bot in (feet and head cell on every open side, including the corridor behind), waits up to 45 s for health 18, eats only if `S.foodPoints() > 0`, and returns `sealed`. The tunnel then digs out cobblestone **ahead** only and goes on to the next cell.
- **After the step** the plain picker sees `iron.need()` false (no food in the bag) and picks `restock`, a surface step that climbs out first, by day. With food it picks `eat`.

## Finding 1 (proven against production decisions): an injured bot with nothing to eat keeps tunnelling for the rest of the iron step

**Case.** During an iron step the bag's food runs out. This is reachable: the step starts with as little as 6 food points (two carrots), and the eaters above use it up. The bot is then hurt (a fall, an arrow, a zombie the combat reflex killed) to between 9.5 and 12 hp. Its food bar is 9 to 17.

**What happens.**
- Nothing heals it. Regeneration needs a food bar of 18 or more, and there is nothing to eat.
- The safety hold is not triggered above `minFightHealth`.
- The tunnel's `stop` and the after-tunnel `goSurface` test do not look at health. Their only hunger clause is `bot.food <= 8`. The bot digs its full branch (12 cells on a trip) and stays down until the step ends.
- Below 10 hp, each cell starts with a 45 s wall-in that cannot heal. A 6-cell tunnel took 6 × 45 s, and the corridor behind the bot was plugged with cobblestone at every cell.

**Proven** (fixtures, against the real `plan.js` and `mining.js`):
1. At 11 hp, food bar 16 and no food in the bag, the iron step's tunnel `stop()` answers `false`, and `goSurface` is not called after a full-length tunnel. Control: a food bar of 8 answers `true` and does call `goSurface`.
2. At 9.8 hp with no food and no hostile, `M.tunnel(0, 6)` ends with reason `length` after 6 cells. It runs `M.defend` 6 times, waits about 270 s of game time, and health is unchanged. Cells x=-1..4 behind the bot are cobblestone. Control: at 14 hp the same tunnel takes no wall-in and no blocks are placed.
3. Bound: once the step ends, `iron.need()` is false and the picker chooses `restock` (with 6 food points, `eat`). The defect lasts **one iron step at most** (600 s budget). It is not a permanent trap.

**Not proven / assumptions.**
- The fixture does not simulate regeneration. The rule it relies on is vanilla's (natural regeneration needs a food bar of 18 or more).
- I claim that `bot.food <= 8` is practically unreachable from 9–17 within one step. This is game-mechanics reasoning, not measured: mining costs 0.005 exhaustion per block, and dropping 8 food points needs 32 exhaustion. It was not checked in game.
- I did not verify that the plugged corridor costs the return. `LD.up` walks back with `dig: false`. Its `enterColumn` fallback uses a digging go-to within 24 blocks, so the climb probably recovers, at the cost of time and possibly more digging.
- Below `minFightHealth` the safety hold preempts the step, which then ends as aborted. The 45 s wall-in band is therefore narrow in production: from `minFightHealth` (9.5 by default) to 10. It is empty if death tuning raised `minFightHealth` to 10 or more. The tunnel-on-without-exit band (about 9.5 to 12 hp) is the main exposure.

**Why tests missed it.** I checked three iron-step rigs: `fix-flag-custom-shaft-round-trip`, `fix-finding-ozo-iron-goal-shaft-shuttle` and `fix-step-iron`. All start at health 20 and food bar 20. The first two also stub `foodPoints: () => 20`. The only low-health case among them is the opt-in revisit path's own readiness check (`bot.health = 8` in the `danger` revisit case). That check is not the tunnel `stop` or the after-tunnel test. In a well-stocked rig an injured bot eats at once, so the missing clause is never exercised.

**Suggested fix (not made here).** Add one clause, `hurt and nothing to eat` (`bot.health < 12 && bot.food < 18 && S.foodPoints() === 0`, with raw meat only if something will eat it), to the tunnel's `stop`, the after-tunnel `goSurface` test and `M.defend`'s wait. In `defend`, do not wait 45 s for a regeneration that cannot happen. Then flip the two `known defect` assertions.

## Other concerns (unverified, lower priority)

- **`brain/mining` chat jobs ("mine iron 10") never check food in the bag.** The idle routine checks only `bot.food >= 12` at start. `danger()` checks only `health < 8` (6 retries × 20 s, then park). `shaft.exitOn` is `["finished"]`, so a job that parks deep stays down. That is intended: `test/mining.shaft2.test.js` asserts "a park leaves the bot where it is ... 'come up' does that". The README's "Leaving the mine" paragraph says it also climbs out when a job parks below y100, which no longer matches. The same file's "parked jobs leave the mine" assertion passes with the bot at y≥19.5, which is consistent with a park before the descent. A deep park (for health) is not tested. I did not trace where that park happens.
- **The night pick for an injured, foodless bot at y40** was `light-home` in a scratch probe (not committed). It is a surface step, so it climbs out first, and `night-home` follows once above y50. I saw nothing harmful, but the probe was not run further.
- **Raw meat only** (iron `need()` counts it double, while `S.eat` and `defend` never eat it): this relies on the auto-eat plugin or the safety module to eat it. Both are loaded by default (`brain/index.js` MODULES), so I did not count it as a defect. It would be one with `plugins` disabled.

## Transferable lesson (for `docs/guides/hands-off-loop-guide.md`, not edited here)

*Generic.* A "keep working" loop needs an exit on **can't recover**, not only on **badly hurt**. Here the job exits on the hunger bar (a cause) but not on "hurt with no way to heal" (the state that matters). A wait-to-heal step that cannot heal only burns time. The test gap is also generic: fixtures stocked "to be safe" hide every branch where a supply has run out. Each supply guard should have at least one rig where that supply is zero.

## Commands run

`node --test test/audit-iron-injured-no-food.test.js` (5/5 pass), `node --test test/fix-flag-custom-shaft-round-trip.test.js` (72/72 pass, unchanged), and one targeted existing test (`mining.shaft2`, "parked shaft job leaves", pass). No broad suite was run.

## Review of #628: does the bot recover after it turns back? (2026-12-13)

This was an independent review of 94e2394. I read the code and ran small offline fixtures in [`test/review-iron-retreat-liveness.test.js`](../test/review-iron-retreat-liveness.test.js). No production code was changed. No server, bed or live state was used.

**Proven offline (fixture 1).** The fixture puts a bot on an empty trip at the bottom of a 32-block ladder shaft. It has 11 hp, a food bar of 16 and no food in the bag. The only bread is in a home chest. These parts run for real: plan.js, ladder.js and the expedition route. Then the actual picker with missions on chooses `restock`, the real restock step takes bread from the chest, and the real `eat` step eats it. The ladder physics, the chest and the bite itself are simulated. The bot climbs to the surface and comes home with the trip reset to `prepare`. The next picks are `restock`, then `eat`, then `iron`. While the bot is injured, the iron step's need gate keeps it out of the mine. Once there is usable food in the bag, the gate opens again.

**Checked by reading only.**
- *Loaded trips.* `need()` skips the injury gate when cargo is aboard, and every retreat point sends a loaded trip through `route.exit`. The gate never blocks a loaded return.
- *A climb that fails during the retreat.* The step fails with `blocked ladder on return` and the trip stays in `extract`. `restock` is an ally of the mission and a surface step, so the picker climbs out through `M.goSurface` first: the ladder, then a digging go-to, then `M.surface`, then the reset. This is the same route a foodless bot had before #628. Before #628 the iron step was not due without food either, because `need()` already required 6 food points.
- *Restart.* The trip is checkpointed, and the same surface-step climb applies.

**Finding (reachable, low to moderate): a retreat that works is charged as a failed run.** `retreat()` ends with `route.fail`, so the step ends `fail` and `missions.stepEnded` adds one to the root's consecutive failures. The budget is 3. The restock and eat that follow are allies, not mission steps, so they do not reset the count. Two ordinary failed iron runs followed by one retreat close the mission as `failed: impossible for now: 3 failures in a row`, and the kind then rests for 30 min (fixture 2, pinned as `known defect`). Before #628 the same bot kept tunnelling, and that run usually ended `ok`. Missions have ended this way in trials before ([OFFLINE-IRON-446-TRIALS](OFFLINE-IRON-446-TRIALS.md)). A possible fix, not made here: report the food retreat as an interruption the mission resumes from, as an abort is, rather than as a failure.

**Minor, not fixed.** These are design limits I noticed, not regressions.
- `cannotHeal` does not count raw meat or golden carrots. The default auto-eat plugin (`brain/plugins`) eats both when health is under 14, so a bot carrying them may turn back even though it could have healed.
- On the plain path with missions off, an injury while the first laddered shaft is being dug registers that shaft at its partial depth as finished (`digging` is set only for expeditions). The same happens with the existing `no ladders` stop.

**Transferable lesson (generic; for the hands-off loop guide, not edited here).** A give-up budget should count failed runs only. When a job safely backs off to recover, such as retreating to eat, charging the back-off as a failure spends the budget that is meant to detect an impossible goal, and a well-behaved job can then be cancelled for being careful.

Commands: `node --test test/review-iron-retreat-liveness.test.js test/audit-iron-injured-no-food.test.js test/fix-flag-custom-shaft-round-trip.test.js` (94/94 pass).

## Follow-up on mission accounting

The finding above describes the original #628 behavior. A verified empty expedition return for food now saves the prepare stage and reports an interruption through the ordinary step runner. The existing cooldown and earlier failures remain. No ingots, successful steps or progress are awarded. A blocked climb still counts as a failure. Loaded returns follow the normal delivery checks. This change applies only to missions with a shipment.

The regression runs the step with two prior failures, verifies that the mission remains open, then checks that another genuine failure still ends it. A separate failed-climb control checks the failure counter. These are offline fixtures with simulated movement and inventory.
