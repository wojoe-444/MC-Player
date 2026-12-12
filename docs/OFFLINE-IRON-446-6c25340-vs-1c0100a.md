# #446 field report for #515 · 2026-12-12 UTC

Both revisions failed dev-03 before pickup and passed dev-01 with **two loaded returns and three verified delivery credits each**. Neither reached 16. Each baseline logged one failed iron descent. Neither candidate logged one, although a long entry stall persisted during other work on dev-03. One fresh run per condition with native randomness cannot establish a rate change or attribute a recovery to a particular control input.

## Results in run order

Run IDs share `iron-shaft-round-trip-20261212-`. Times are scenario seconds from roughly three-second samples. The last sample can exceed the 900 s limit. Home means Y≥63 within eight horizontal blocks of (5,3). The judge requires descent to Y≤50, pickup, subsequent surface return, no deaths and no new standing pillars. Delivery credit comes separately from the mission checkpoint.

| World | Code | Run | Verdict | End | First Y≤50 / ≤40 | Min sampled Y / registered foot | First raw / surface / home | Checked loads | Credit |
| --- | --- | --- | --- | ---: | --- | --- | --- | --- | ---: |
| dev-03 | 6c25340 | 061443 | Bot failure | 901 | 289 / 369 | 32 / 32 | — | — | 0 |
| dev-03 | 1c0100a | 062957 | Bot failure | 900 | 276 / 601 | 17 / 16 | — | — | 0 |
| dev-01 | 6c25340 | 064507 | Pass | 901 | 206 / 286 | 20 / 21 | 378 / 399 / 399 | 1 + 2 | 3 |
| dev-01 | 1c0100a | 070019 | Pass | 902 | 273 / 388 | 16 / 16 | 452 / 468 / 468 | 2 + 1 | 3 |

## Entry, recovery and delivery

**dev-03.** Both first reported insufficient ladders (3/50 and 48/50). Baseline samples stayed at (10.51,64,3.49) from 510.3–587.5 s. A 41.560 s iron step ended at 06:24:01 with `no path to registered shaft bottom`. The bot was below the entry by 590.5 s, but the mission ended paused in descend. The candidate stayed at (10.52,64,3.50) from 368.7–406.5 s during a failed 235 s storage-room step. It was below the entry by 409.5 s. Later stuck and jumping flags were underground near Y54. Five iron successes followed the shortage and the mission remained active in extract. Neither run tested a loaded return.

**dev-01 baseline.** After pickups at Y40 and Y32, checked smelts at 06:52:08 and 06:55:40 yielded one and two ingots. The second pickup began at 565.9 s and reached home by 602.7 s. Samples then stayed at (10.53,64,3.51) from 627.4–667.2 s. A 41.733 s no-path failure ended at 06:56:22. The bot descended again by 701 s and logged iron success at 06:58:19. At 06:58:28 a torch followed stone removal at (10,20,3) by 489 ms. The registry stopped at Y21 with `ladder would not hang at y20`. The mission was paused in extract.

**dev-01 candidate.** After a 21/50 ladder shortage, pickups at Y40 and Y32 produced two and one ingots at 07:08:39 and 07:11:35. The second pickup appeared at 615 s and reached home by 655.5 s. No sustained entry stall appeared. After placing the Y27 ladder, the bot reported `extension interrupted: could not dig y26` at 07:13:13. The cause is unknown. It resurfaced, re-entered, dug Y26 at 07:13:43 and placed its ladder 800 ms later. The shaft reached Y16 and another descent began by 898.7 s. The mission remained active in descend.

All four smelts had checked inventory evidence matching raw loss to ingot gain with one coal consumed per batch. Both dev-01 checkpoints retained three credits and zero cargo. Neither showed a third delivery. No candidate placed a torch in the shaft column. Neither reproduced the earlier Y28 torch repair followed by a failed drop, so that specific recovery remains untested here.

## Safety and flags

All runs had minimum sampled health 20, zero deaths, zero new standing pillars and one surface-block flag. No lava, flooding or fall damage was evident in the journals or safety logs. Gate violations were all torch spacing with zero blocks. Gate totals are independent of weighted bed flags.

| Run | Weight | Other bed flags | Torch gate violations |
| --- | ---: | --- | ---: |
| 061443 | 11 | pillar attempts ×2, repeated failure ×2 (storage-room) | 3 |
| 062957 | 11 | repeated failure ×2 (storage-room), stuck, jumping | 4 |
| 064507 | 2 | repeated failure (wood-stock) | 24 |
| 070019 | 6 | cannot harvest (stone with torch), repeated failure (iron), torch spacing | 10 |

## Reproduction and evidence

From clean harness `1c0100a293d3cac8379c23c2eadd200b97966002`, run dev-03 then dev-01, each with baseline `6c25340b6380061f2736150a1496c3e5a35df4de` then the harness SHA as candidate. Use full SHAs in `$sha` and the development ID in `$world`.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$main = "$HOME/Downloads/MC-Player"
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world $world --repeat 1 --fresh --keep --modules "$main/node_modules" --vendor-modules "$main/vendor/node_modules"
```

Manifest conditions matched within pairs. Dev-03 hills seed 1522 used fixture prefix `38298541c01b` and key `61a3b3ea10a9b4ba`. Dev-01 flat seed 1082 used `83b9a5356ee6` and `4a639f1ea4907015`. All shared bed `81017d4597`, Ozo profile `b7b67a868b2a`, seed files `5fb0484c687c`, repeat 0, native randomness and identical dependencies (Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7, Mineflayer 4.39.0).

The localhost bed ran 06:14:43–07:15:32 UTC with normal locking, closed-client preflight and 30 s guards. No skips, aborts, fixture or infrastructure errors. Final lock and child checks were clear. No paid calls, live data or held-out worlds. This leaves #446 acceptance and other-scenario regression testing open.

Retained under `~/.mc-player-offline/runs/<run-id>/` are manifests, results, samples, flags, the registry and ledger in `bot-shared/`, and mission checkpoints, journals, safety and gate logs in `bot/brain/state/`. Bed summaries are in `~/.mc-player-offline/baselines/`.
