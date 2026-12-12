# #446 candidate 8e23f29 vs f98788f: guarded offline iron-shaft-round-trip trials (dev-01, dev-03)

Tester report, 2026-12-12 (UTC). Development worlds only. Roadmap #439, issue #446 (merged as #483), design in `docs/MISSIONS.md` ("The iron expedition in the gameplay plan").
**No tuning was done, no code changed, nothing pushed.** One run per cell: this is a smoke-level comparison, not a statistical one (see "Limits").

## Verdict in one paragraph

Missions were verifiably active in all four runs, and the judge was the same code for both sides. On 8e23f29 the new #446 expedition **never got to dig its shaft in either world**: the iron step failed three times in a row
with `shaft stopped: could not dig y63`, so the mission ended as `failed: impossible for now: 3 failures in a row` after 65-117 s of mission time and the plain picker played on. The unchanged **torch-at-the-shaft-foot conflict still
happened in all four runs** (baseline and candidate). On the candidate, dev-01 went from pass (baseline) to fail (no iron at all), and dev-03 reached raw iron only at 872 s of 900 s with no time left to return. Nothing
about #446's pickup, return or home smelting could be exercised on the candidate. With n=1 per cell and large run-to-run noise (below) this is **not** proof of a regression in play strength, but it is clear evidence that the
new route's first dig step fails in this bed, and that the headline #446 claims (checked descent without torch conflict, verified return, home smelt) are **unproven** here.

## Exact conditions

| Item | Value |
| --- | --- |
| Command (one per arm, run from this worktree at 8e23f29) | `AUTOPILOT_MISSIONS=1 AUTOPILOT_RETRY=shadow node tools/offline/bed.js baseline --commit <sha> --scenarios iron-shaft-round-trip --set dev --world <dev-01\|dev-03> --repeat 1 --fresh --keep --modules <main checkout>/node_modules --vendor-modules <main checkout>/vendor/node_modules --json <scratch>/arm-<sha>-<world>.json` |
| Why `baseline` | it takes the bed's exclusive lock, runs the preflight and the 30 s guard, pins the commit (resolved to its sha, never a folder) and refuses `--ignore-world` |
| Commits (pinned) | baseline `f98788ff1e32f6c204a3cde95828459206973214`, candidate `8e23f2929e1cd6e0fcbff5a0bbee6457f9c13802` |
| Experiment flags (in every manifest) | `AUTOPILOT_MISSIONS=1`, `AUTOPILOT_RETRY=shadow` (same on both sides) |
| Time limit, repeat, cache | 900 s, repeat index 0, `--fresh` (no cached run used or reused) |
| Worlds | dev-01 (seed 1082, flat, fixture `83b9a5356ee6`), dev-03 (seed 1522, hills, fixture `38298541c01b`): identical condition keys on both sides (`4a639f1ea4907015`, `61a3b3ea10a9b4ba`) |
| Profile | ozo, profile hash `b7b67a868b2a`, seed files `5fb0484c687c`, native `Math.random` (no `--bot-random-seed`) |
| Dependencies | node v22.23.5, OpenJDK 21.0.7, server jar sha1 `6e64dcabba3c01a7271b4fa6bd898483b794c59b`, mineflayer 4.39.0, minecraft-protocol 1.68.0, bed version `b63582bebf` |
| `--keep` | used so the bot's state folder (mission checkpoint, trace, journal, ledger) could be read afterwards; kept under `~/.mc-player-offline/runs/<id>/` (about 17 MB each) |
| Not used | `--ignore-world`, `--allow-acceptance` (no held-out world touched), campaigns, `--dir`, any live process, LAN world, `MC-Player-live`, Walter's saves |

Scheduling: another tester held priority (their f98788f dev-01 runs `...-025839`, `-031358`, `-032913`, the last under other flag sets). I did not touch their lock, runs or data; I waited until the bed had no lock holder and no `bed.js` process for four
continuous minutes (03:44:34Z to 03:48:41Z), then ran the four arms back to back, each taking the normal lock itself (a refusal would have stopped the series; none occurred). Disk free was 133 GB at start (guard minimum 5 GB). Game and live-bot guards were clear at every preflight.

Judge unchanged: the bed code (scenario checks, runner, scoring) was this worktree's 8e23f29 for **both** sides, only the bot code differed. Between the two commits `scenarios.js` changed only by a `worldCheck` wrapper that is a no-op without multiplayer; the iron-shaft-round-trip checks
(`went down <= 50`, `raw iron`, `back on the surface after the iron`, `new pillars`, `deaths`) are identical. Every result carries the same five checks.

## Runs

Run folders are in `~/.mc-player-offline/runs/` (not committed; they hold the full `manifest.json`, `result.json`, `samples.jsonl`, `flags.jsonl`, `steps.jsonl`, ledger and the kept `bot/` state).

| Arm | Run id (suffix) | Wall time (start to end, incl. setup) | Scenario s | Outcome | Deepest Y | Raw iron | Back on surface after iron | Deaths | Weighted flags |
| --- | --- | ---: | ---: | --- | ---: | --- | --- | ---: | ---: |
| f98788f dev-01 | 20261212-034857 | 15 m 12 s | 901 | **pass** | 47 | 461 s (4 raw) | 545 s | 0 | 30 |
| f98788f dev-03 | 20261212-040408 | 15 m 11 s | 900 | bot-failure | 48 | none | no | 0 | 8 |
| 8e23f29 dev-01 | 20261212-041920 | 15 m 14 s | 903 | bot-failure | 49 | none | no | 0 | 8 |
| 8e23f29 dev-03 | 20261212-043434 | 15 m 11 s | 900 | bot-failure | 45 | 872 s (6 raw) | no | 0 | 12 |

Stage times in seconds (3 s sample resolution; "-" = not reached):

| Arm | left home | y<=60 | below y50 | below y40 | first raw iron | surface after iron | home after iron |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| f98788f dev-01 | 34 | 24 | 280 | - | 461 | 545 | 545 |
| f98788f dev-03 | 34 | 24 | 204 | - | - | - | - |
| 8e23f29 dev-01 | 37 | 24 | 409 | - | - | - | - |
| 8e23f29 dev-03 | 37 | 24 | 348 | - | 872 | - | - |

## Evidence by question

**Mission actually active (all four runs).** Each checkpoint `brain/state/autopilot-missions.json` is tagged with that run's world id, and the journal has an `iron-expedition` episode with `by: mission` decisions, `displaced:` interruptions and `mission-hold` steps.
Baseline arms: an active `iron-expedition` (phase `work`, goal text "iron for the next tools and armor (16 units), then back home", done = 16 `raw_iron`/`iron_ingot` AND within 24 blocks of home; dev-01 7 runs, 4 displacements; dev-03 3 runs, 4 displacements).
Candidate arms: a different episode goal, "bring home and smelt 16 newly mined iron" (the #446 `delivered` expedition), which is how the two code paths are told apart. Both candidate missions ended in `history` as `failed`, see below.
Retry policy was in shadow on both sides (`autopilot-retry.json` is written; the mission layer notes its holds in step results).

**Shaft and descent.**
Baseline: dev-01 dug the shaft column (8,y,3) from 251 s to Y47 (17 ladders), mined 4 raw iron in a side area at Y47 and came home. dev-03 shaft Y48, no iron.
Candidate: the #446 route did not start digging. In both worlds the iron step returned `shaft stopped: could not dig y63` three times within 117 s (dev-01 at 04:23:10, 04:24:36, 04:25:07Z) and 65 s (dev-03 at 04:38:00, 04:38:43, 04:39:18Z), with a `pursue` failing `waiting for the mine shaft` between, and
the mission was closed `failed: impossible for now: 3 failures in a row` (30 min backoff). The ladder code reports that string when `S.digBlock` returns false for the first block below the entry (`brain/autopilot/ladder.js:259-260`). The retained logs do not say why that dig returned false, and I did not diagnose it.
Hypothesis only (not tested): the expedition path calls `digBlock` without `force`, while the old path passes `force: true` (same lines), so a refusal such as "established block" would show up there first. After the mission ended, the plain iron step dug the shaft anyway: first shaft-column dig at 381 s (dev-01) and 322 s (dev-03), i.e. later than the baseline (251 s, 175 s), and stopped at Y49 / Y47.

**Torch conflicts: present in all four runs.** In the ledger, an `autopilot` torch was placed in the shaft column at the foot 439-876 ms after that cell was dug, and the shaft registry then ended `ladder would not hang at y<N>` with N equal to that torch's Y:

| Arm | Dig-to-torch gap | Torch cell (x,y,z) | Registry end |
| --- | ---: | --- | --- |
| f98788f dev-01 | 492 ms | 8,47,3 at 277 s | ladder would not hang at y47 |
| f98788f dev-03 | 876 ms | 8,48,3 at 201 s | ladder would not hang at y48 |
| 8e23f29 dev-01 | 439 ms | 8,49,3 at 404 s | ladder would not hang at y49 |
| 8e23f29 dev-03 | 610 ms | 8,47,3 at 348 s | ladder would not hang at y47 |

This is the same collision documented in `docs/MISSIONS.md` for 8846944 (stone dug at (8,49,3), torch 441 ms later). The candidate's light guard (`brain/safety/light.js`, skip while `bot._ladderWork` covers the cell) is only armed for expedition digs. Because the expedition never dug in these runs, the guard was **not exercised**; I did not
establish whether the later plain digs ran in expedition mode. The ledger identifies the bot, not the call site. `torch_spacing` flags also appeared in f98788f dev-01 and 8e23f29 dev-03 (the latter alongside a gate violation at (8,47,-14) raised from `mining.js` tunnelling). Every run also logged the same early `torchSpacing` gate violation at home (5,65,3).

**Pickup.** f98788f dev-01: raw iron 0 to 4 in the bag between 461 s and the climb (inventory samples). 8e23f29 dev-03: raw iron 0 to 6 at (2.6, 45, 23.5) around 872 s, a side area about 20 blocks from the shaft, 28 s before the limit. No pickup in the other two. No pickup was credited by a mission in any run (no candidate mission was alive when iron appeared).

**Return.** Only f98788f dev-01 returned: surface and home at 545 s (the check does not separate the two), bag at (7.5, 64, 5.5). 8e23f29 dev-03 was still at Y45 when time ran out. `new pillars` 0 and deaths 0 in every run.

**Home smelting.** Only f98788f dev-01 smelted: step `iron-smelt` at 03:58:58Z, skill `smelt` raw_iron x4, verified `checked` (gain 4 ingots, loss 4 raw, coal -1, 42 s), then `iron_pickaxe` in the bag at 637 s. This is the plain path's smelting; the candidate's batched delivery credit (`docs/MISSIONS.md`, Deliver) never ran, so it is **unexercised**.

**Judge.** Same bed code, same five checks, same fixtures and condition keys on both sides (above). Passing/failing here uses only those five checks; they do not check smelting or delivery, so f98788f dev-01's "pass" and the candidate's "fail" are judged identically.

## Comparison, regressions, noise

* dev-01: f98788f pass, 8e23f29 fail (pass to fail, n=1). dev-03: both fail, candidate reached raw iron (872 s) and baseline did not (the earlier 8846944 dev-03 run also failed).
* Time to below Y50 was slower on the candidate in both worlds (409 vs 280 s, 348 vs 204 s), consistent with the mission failing and the plain shaft starting later.
* New behaviour visible on the candidate: the #446 expedition fails fast and hands play back (bounded exit works as designed: 30 min rest, plain picker continues). That is the safe-failure path, not the intended outcome.
* **Noise warning.** The other tester's f98788f dev-01 runs under other flag sets (none, `AUTOPILOT_RETRY=shadow`, `AUTOPILOT_RETRY=on` + `AUTOPILOT_MISSIONS=1`; read only, from their `result.json`) all ended bot-failure, while this f98788f dev-01 with missions+shadow passed. The bot is non-deterministic, so one pass or one fail per cell
  cannot separate the candidate from noise. The six-for-six repeat of the same `could not dig y63` text is the only part that looks systematic.

## Limits

* One run per cell, flat and hills dev worlds, vanilla server, one bot: no confidence interval, no paired test. No held-out (acceptance) world, no mid-dig interruption, no insufficient-wood case, no restart case (the #446 acceptance items in `docs/MISSIONS.md` remain open).
* The `GOAL` transition lines and `G.mission.status().active.trip` stages from the #446 design were **not captured** by the bed (only `join-tail.log`, which holds none, and the mission checkpoint, which has no `trip` once the mission ended). Stage-by-stage trip evidence for the candidate does not exist in these runs.
* The cause of the failing `digBlock` at y63 is not identified; the hypothesis above is untested. A bed run with a trace of `S.digBlock` refusals (`KNOWN`/`ZONE` log lines) would settle it; those lines were not in the retained logs.
* Torch-conflict attribution is by ledger time proximity and the registry's end text; the exact placing call site is not proven.
* Baseline and candidate used the bed's borrowed `node_modules` from the main checkout (read only), identical for both.
* `--fresh` appends to the bed's own `results.jsonl` and `run-cache.jsonl` for these four run keys only; nothing else in the bed folder was changed, and no verdict history entry was added (`baseline` does not write verdicts).

## Reproduce

From a checkout containing `tools/offline` (this worktree is at 8e23f29), with the game and live bots closed and no other `bed.js` running, run the command above for each of the four (commit, world) cells with the two experiment flags exported. Compare `runs/<id>/result.json` and read
`bot/brain/state/autopilot-missions.json`, `bot/brain/state/journal/*.jsonl` and `bot-shared/ledger/*/*.jsonl` for the mission, step and torch evidence quoted here. Next experiments (not run, no tuning here): repeat both arms with `--repeat 3` for noise, and capture the `digBlock` refusal reason for the first rung at y63.
