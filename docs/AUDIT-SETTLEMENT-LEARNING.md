# Adversarial audit: settlement-v1 cooperation and #470 learning (offline)

**Audited revision:** main at `2d2848f`. **Method:** I wrote the falsifiers below before reading any implementation. Then I read the judges and harnesses and wrote synthetic negative controls in [`test/offline.audit-cooperation-learning.test.js`](../test/offline.audit-cooperation-learning.test.js). **Not done:** no server, bed, live data, acceptance worlds, network, paid calls or field runs. Production code, judges, existing tests and guides are unchanged. Nothing here shows how the players actually behave. It shows what the referees would credit.

## Settlement follow-up after the audit

F2 is fixed in the revised scorer. S1 and S1b are mandatory regressions. The handoff check now reconciles supplier and baker server counts, both final inventories and the empty barrel with the agreed, ordered receipt history. The original findings and verdict below describe the audited revision. Existing results retain their original verdict. See [Settlement v1](SETTLEMENT.md#read-only-f2-rescore) for a read-only reassessment of this check and its evidence limits.

The synthetic controls narrow the interpretation of a pass. F3 measures scripted coordination with predetermined roles and refusals. F6 measures an opportunity to rest, which an always-rest step can satisfy. Neither establishes independent choice. No field result was examined.

## Learning follow-up after the audit

The original verdict, findings and reproduction counts below describe the audited revision. For #470, [protocol v2](LEARNING-TRIAL.md) addresses F1 and F5 by retaining raw idea counts and retiring ambitions scores in both kinds of window. F4 now requires compatible frozen gametime and daylight, with at most 20 ticks of jitter and no phase mismatch at either projected boundary. L4, L5 and L6 are mandatory synthetic regressions. This follow-up provides no field evidence or authorization to start a study.

## Original verdict on 2d2848f

| Campaign | Recommendation | Blocking fix |
| --- | --- | --- |
| Settlement v1, 145-minute segment | **GO as a coordination and execution trial.** **NO-GO for calling a pass "genuine cooperation"** until F2 is fixed and F3 is acknowledged in the doc. | None for running. The judge re-scores from retained stats, inventories and the board journal, so F2 can be applied afterwards to the saved evidence. |
| #470, 100-day frozen study (54 attempts, 120 server hours) | **NO-GO as frozen today.** GO after F1 and F4 (and ideally F5). | The harness is frozen at `init` ("changes to the harness require a new study"), so these fixes must land before `init`. Each is a few lines. |

Even with every fix, #470 can only **describe** four matched pairs, as LEARNING-TRIAL.md already says. It cannot establish experience-driven improvement statistically. Plan for many null or tied probe metrics (see "Unproven risks").

## Prespecified falsifiers (written 2026-12-12T23:10:39Z, before reading code)

Only the claims in [SETTLEMENT.md](SETTLEMENT.md) and [LEARNING-TRIAL.md](LEARNING-TRIAL.md) had been read. The note was written in the same session as this commit. It has no independent timestamp.

| Id | Falsifier | Outcome | Evidence |
| --- | --- | --- | --- |
| S1 | A handoff or receipt is credited without counterparty-side evidence | **Gap** | F2: tests `GAP S1`, `GAP S1b` |
| S2 | Script-only success: the "negotiation" cannot have said otherwise | **Gap (claim level)** | F3: `LIMIT S2` |
| S3 | Resume double-counts cumulative evidence | Held, by reading only | `observations()` adds sample counts, `visited` is sticky and stats are the world's own cumulative file. No double count found. Not executed. |
| S4 | Private chest emptied or refilled still passes | Held | Requires exactly 1 iron in the chest, `open_chest` = 0 and `mined.chest` = 0 for both players (`CONTROL S1c`) |
| S5 | Leisure satisfied by a stub or forced choice | **Weak** | F6: `LIMIT S3` |
| S6 | Missing stats pass | Held | A missing stats file zeroes `play_time` and fails survival and property checks |
| S7 | Extra restarts or stops not charged | Held | Covered by the existing settlement test and the client-count check |
| L1 | Environmental progress reported as learning; probes differ beyond private state | Partly held | Held: `CONTROL L1` (campaign curves move, matched probes report exactly 0). **Gap** on the clock: F4, `GAP L4` |
| L2 | Reset leak outside the replaced folder | Held, within static search | `CONTROL L1` asserts every reset start equals first life. The child env is an allowlist (no APPDATA, HOME or USERPROFILE). The shared dir lives inside `brain/state`. The bot folder is rebuilt each session. `xaero.js` falls back to a cwd-relative path. Nothing in `brain/` writes to the temp or home directory. |
| L3 | Null treated as 0, or a missing arm enters the mean | Held | `CONTROL L3`: one missing arm gives a null delta, and coverage drops to 3/4 |
| L4 | No-opportunity window scores, or a degenerate trace wins | **Gap** | F1 `GAP L6`, F5 `GAP L5`. Idle-wins-independence is already disclosed. |
| L5 | Memory contrast vacuous | Held | Requires `memoryFiles > 0` on retained and a distinct state hash. The bed also requires a valid map with cells > 0. |
| L6 | Counter rollback or negative increments accepted | Held, by reading | `after < before` gives null efficiency |
| L7 | Day credit from sleep, startup drift or code drift | Held, by reading | Credit uses gametime, not daytime. Each step re-hashes code before and after play. |

## Findings, most consequential first

**F1. #470 probe "ambitions" rises with memory by construction (high: a false learning signal).** A revisit idea is proposed only from a memory older than the persona's `ripen` days (`brain/autopilot/interests.js:176`). That is 2 days for `ozogo444` and 3 for `ozooffline`. A probe lasts 6,000 ticks, so it crosses at most one day boundary. A first-life arm therefore cannot even propose an idea, and its ambitions score is 0 rather than null. The retained arm can complete ideas that ripened earlier. So retained minus reset is ≥ 0 on every probe, even if the retained memory made the bot no better. `GAP L6` reproduces this with the real interests module: retained proposes an idea, and first life proposes none in either persona. **Fix:** remove ambitions from probe pairs or report the reset arm as null (no opportunity). Alternatively, preregister it as a memory-use count, not improvement.

**F2. Settlement "two measured handoffs leading to bread" has no item conservation (high: false credit).** The check combines self-written board receipts, barrel *open* counts, Ozo picking up 6 wheat and Smeo crafting 2 bread. Two counterfactuals both get a perfect score with every check passing (`GAP S1`, `GAP S1b`). In S1, Ozo still holds all 6 wheat and Smeo mined and picked up 6 wheat itself. In S1b, Ozo dropped 6 wheat on the ground (a rule 4 item pile) and Smeo picked them up. The judge-side gap is CONFIRMED. A field path is PLAUSIBLE: a deposit that fails silently plus Smeo harvesting on its own, which JOINT-BAKERY.md already lists among cooperative-trust limits. **Fix (verified as an audit-only oracle in `CONTROL S1d`):** add to that check `ozo.picked_up.wheat = 6`, Ozo ends with no wheat and dropped none, and Smeo mined, picked up and dropped no wheat. With the empty-barrel check this closes the wheat ledger, and the honest baseline still passes.

**F3. The "designed conflicts" and the role split are decided before play (medium: claim level).** `brain/joint/settlement.js:52` fixes who asks for what. Smeo's hoe request is refused by the constant never-trade regex (`brain/negotiate/engine.js:26,261`). Ozo's iron request can only be "unavailable", because nobody holds iron. The judge accepts only those two answers and only supplier=Ozo, baker=Smeo. It recomputes that split with the same deterministic `split()` both players run. A pass therefore cannot tell negotiation from two copies of one function agreeing (`LIMIT S2`). SETTLEMENT.md partly says this already. Its sentence "the normal negotiators decide" overstates it. **Fix:** describe these checks as scripted-conflict conformance. For a real cooperation claim, add a fixture item whose answer depends on the giver's spare stock or wants, and accept either grounded answer.

**F4. #470 counts probe pairs as matched without comparing start clocks (medium).** `play()` allows `zero - saved.time` up to 600 ticks per arm. `report()` compares world, state, memory files and the live bag, position, health and food, but not `clock.zero`. Arms 600 ticks apart are still "matched" (`GAP L4`). Thirty seconds can move a quarter-day probe across dusk or the sleep window. LEARNING-TRIAL.md says to keep clock records but does not gate on them. **Fix:** in `report()` also require `|a.clock.zero − b.clock.zero|` ≤ a small tolerance (for example 20 ticks), or tighten the drift allowance for probes.

**F5. #470 campaign ambitions reward forgetting for repeated work (low: those curves are already marked confounded).** `learning-bed.js run()` subtracts each arm's *own* remembered ideas. In a 5-day block a reset arm re-earns the same idea every block, while its retained twin earns nothing for the same physical play (`GAP L5`: `{retained: 0, reset: 1}`). **Fix:** count against ideas completed anywhere in that world's history, or drop ambitions from the campaign curves.

**F6. Settlement leisure accepts a do-nothing whimsy (low).** The passing baseline's whimsy step does nothing and always reports `rest`, yet "leisure choices on multiple days" passes (`LIMIT S3`). Resting is a legitimate choice, so this is not wrong. But it means the check cannot detect lost autonomy where the free-time slot runs but nothing chooses. **Fix (optional):** record the menu offered and the pick together, and report the share of non-rest picks rather than gating on it.

## Unproven risks (not executed)

* **#470 coverage.** In a 6,000-tick probe with mobs off, few injuries (health ≤ 10) and few excursions of 16+ blocks are likely. Recovery and navigation may be mostly null. Independence may saturate near 1, and efficiency counts only a few crafts. The 120-hour study could end with low coverage. Look at the first probe's counts before spending the remaining budget.
* **Retained minus reset is not only "experience".** The reset arm also loses operational state: goals, mission state, promises and home context. A positive delta could come from remembered setup rather than learned skill. LEARNING-TRIAL.md says no single memory module can take credit. Interpret deltas with that in mind.
* **Field behaviour is untested here.** That includes real clients, server stats, timing and whether F2's counterfactual can actually happen.

## Reproduce

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/offline.audit-cooperation-learning.test.js
```

Expected on `2d2848f`: 11 tests, 6 pass, 5 `# TODO` (the GAP tests assert the *desired* behaviour and currently fail, which does not fail the run). Once a fix lands, its GAP test should pass. Drop the `todo` mark then. Runtime varies with load, from about 10 s to 3 min on this shared machine. Most of it is the two full 49-step ledger controls.

## What transfers beyond Minecraft

* **Check what a metric can score with no opportunity before reading a contrast.** A metric that needs remembered history in order to score at all will always favour the arm with memory (F1). This is generic to any ablation of memory in an agent.
* **Credit a handoff only when the item ledger closes.** Self-reports plus "container opened" are not a transfer (F2). This is generic to multi-agent receipts.
* **A judge that accepts exactly one scripted outcome measures conformance, not decision-making (F3).** This is generic to evaluations of negotiation and cooperation.
* **Gate "matched" on every input that can differ, clock included, not only on what was easy to hash (F4).**
