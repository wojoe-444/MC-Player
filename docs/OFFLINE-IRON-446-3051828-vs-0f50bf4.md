# #446 iron shaft trials on dev-01 and dev-03

On 2026-12-12 UTC, both revisions passed dev-01 and failed dev-03. The candidate reached Y50 sooner in both worlds and earned **one verified home delivery credit on dev-01**. Neither revision completed the 16-ingot mission. The baseline smelted more iron on dev-01 after its mission had failed. One fresh run per condition with native randomness cannot establish a change in success rate or isolate any one code change.

## Results

Run IDs share the prefix `iron-shaft-round-trip-20261212-`. Times are seconds on the scenario clock, sampled about every three seconds. The bed reports the last sample past the 900-second limit. A dash means the stage was never observed.

| World | Commit | Run | Verdict | Elapsed | First Y≤50 | First Y≤40 | Min Y | First raw | Surface / home after pickup | Checked ingots | Mission credits |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| dev-01 | 3051828 | 045455 | Pass | 903 | 370 | — | 47 | 450 | 462 / 462 | 5 | 0 |
| dev-01 | 0f50bf4 | 051010 | Pass | 902 | 224 | 304 | 33 | 378 | 390 / 390 | 1 | 1 |
| dev-03 | 3051828 | 052522 | Bot failure | 902 | 357 | — | 48 | — | — | 0 | 0 |
| dev-03 | 0f50bf4 | 054034 | Bot failure | 902 | 255 | 366 | 20 | — | — | 0 | 0 |

The judge checks descent to Y50 or lower, pickup, subsequent surface return (Y≥63), new pillars and deaths. Its home milestone uses horizontal distance ≤8 from (5,3) at surface height. Mission credit separately requires the expedition's home and cargo checks and verified production. A checked smelt alone cannot establish credit.

## What happened underground

**Both baselines.** Each mission logged `shaft stopped: could not dig y63` three times and ended with three consecutive failures before the first recorded shaft dig. The logs do not identify the refusal cause. Subsequent play dug at (8,64,3) and placed 15 ladders through Y49. In each run a torch was placed at (8,48,3) after stone removal, 482 ms later on dev-01 and 736 ms later on dev-03. Both registries end with `ladder would not hang at y48`. Ledger timing identifies the shared cell and writer, without proving the placing call site.

On dev-01 the first raw item appeared at Y48. The journal records checked smelts of one and four raw iron at 05:02:57 and 05:05:23 UTC, each with matching ingot gain and one coal consumed. Mission history already showed failure at 05:00:05. On dev-03 there was no pickup or smelt.

**Candidate dev-01.** The shaft at (10,64,3) reached its registered target Y32 with 32 ladder placements and no torch placement in that column. The first raw item appeared at (10.5,40,8.6). The mission episode recorded a checked smelt at 05:17:01 UTC with raw iron −1, coal −1 and ingots +1. The saved root trip was active in `extract` with `delivered: 1` and `cargo: 0`. A later iron step failed at 05:18:34 with `no path to registered shaft bottom`, followed by a successful iron step at 05:25:05.

**Candidate dev-03.** The first iron step reported `short of ladders 12/50`. Three successful iron steps followed. The ledger and journal separate two torch conflicts from the mission exit.

| UTC | Evidence at shaft (10,64,3) |
| --- | --- |
| 05:48:09 | Stone removed at Y28, then a torch placed there 781 ms later while the mission was active. |
| 05:50:02–03 | Torch removed, ladder placed 388 ms later at Y28, then stone removed at Y27. |
| 05:50:23 | Iron step failed with `extension interrupted: did not drop`. |
| 05:51:19 and 05:52:30 | Two `no path to registered shaft bottom` failures ended the mission. Samples from scenario seconds 600–690 show the bot at the entry, Y64. |
| 05:55:01–12 | After mission failure, a ladder was placed at Y27. At Y20 a torch followed the dig by 470 ms. The registry ended at Y21 after 43 ladder placements with `ladder would not hang at y20`. |

The Y28 repair succeeded. The next drop and re-entry remain the clearest failures to reproduce. The later Y20 collision occurred after the mission ended. Neither dev-03 run found raw iron, so neither tested a loaded return.

## Safety and guard checks

All four runs had zero deaths, zero new pillars left standing and minimum sampled health 20. Every run flagged surface blocks once. The gate logs recorded only torch-spacing violations and no blocks. Gate counts and weighted bed flags are separate measurements.

| Run | Weighted flags | Additional bed flags | Torch-spacing gate violations |
| --- | ---: | --- | ---: |
| 045455 | 7 | repeated failure, oscillation | 3 |
| 051010 | 12 | torch spacing, repeated failure ×2, stuck, jumping | 8 |
| 052522 | 2 | repeated failure | 3 |
| 054034 | 4 | cannot harvest (stone with torch) | 3 |

The cancelled run `045005` remains intact and excluded. It had no result and its manifest specified retry `on`. Its owner PID was gone and no orphan server or bot was found. The bed recovered the dead owner's lock through normal acquisition. Each invocation took and released its own lock with client-closed preflight and 30-second guards. No aborts, fixture failures or infrastructure errors occurred. The final lock and process checks were clear. No LAN, live data, held-out worlds, guard overrides or schedule changes were used.

## Reproduction and evidence

The same localhost judge ran from `0f50bf40a569bc9fe75513d3639a795a0bf203f8` for all four runs, 04:54:55–05:55:47 UTC. The baseline was `3051828bb988a23d4d19609b0166b4fab92eaea5`. For each world in order, dev-01 then dev-03, run the baseline then the candidate with the full SHA in `$sha` and world ID in `$world`.

```powershell
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$main = "$HOME/Downloads/MC-Player"
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world $world --repeat 1 --fresh --keep --modules "$main/node_modules" --vendor-modules "$main/vendor/node_modules"
```

Manifest comparisons confirmed matching conditions within each pair and identical dependencies, profile, repeat index 0, random setting and bed version across all four. Bed `8042a39df4`, Ozo profile `b7b67a868b2a`, seed files `5fb0484c687c`, Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7 and Mineflayer 4.39.0.

| World | Terrain | Seed | Fixture prefix | Condition key |
| --- | --- | ---: | --- | --- |
| dev-01 | flat | 1082 | 83b9a5356ee6 | 4a639f1ea4907015 |
| dev-03 | hills | 1522 | 38298541c01b | 61a3b3ea10a9b4ba |

Local evidence under `~/.mc-player-offline/runs/<run-id>/` includes `manifest.json`, `result.json`, `samples.jsonl`, `flags.jsonl`, `bot-shared/registry.json`, `bot-shared/ledger/*/*.jsonl` and the mission checkpoint, journal and gate log in `bot/brain/state/`. The bed also wrote its normal summaries under `~/.mc-player-offline/baselines/`. Only this report is committed.
