# Guided detour prechecks, 12 December 2026

**Stopped before play. Bed slot released.** The required serial checks failed. No development invocation or retry ran. The [earlier interrupted series](DETOUR-FIELD-2026-12-12.md) and its workspace remain separate and unchanged.

## Checks on the frozen revision

The checkout was clean at `eb67a60e11d526996a95a41f94b57f681a8bffb8`. PowerShell used Node v22.23.5 with both `NODE_PATH` and `MC_OFFLINE_MODULES` set to `C:/Users/walte/Downloads/MC-Player/node_modules`. Following the [field protocol](DETOUR-RUNNER-DIAGNOSIS.md), the commands ran in order from about 21:35 to 21:40 EST.

```powershell
node tools/offline/detour-series.js --dry-run
node --test --test-concurrency=1 test/offline.detour-comparison.test.js test/offline.detour.test.js test/offline.experience-route.test.js test/offline.experience.test.js test/travel.use.test.js test/travel.record.test.js test/offline.experience-clock.test.js
```

The dry run passed simulated staging for north-narrow, south-wide and sealed-west in that order. The serial suite exited 1 after 317.494 seconds with 81 passes, one failure and no skips or cancellations. All seven clock tests passed.

Test 38 failed in the [synthetic effect test](../test/offline.experience.test.js#L262). The null case passed. For the negative case, route-revisit, depleted-site, false-belief and terrain-transfer each returned `inconclusive` where the assertion expected `hurt`. The assertion stopped the loop before its positive case. The transcript establishes the mismatch but does not identify its cause.

## Field evidence and release

The shared 2400-second budget never started. All three courses were unrun, with zero pilots, checkpoints or pairs. There are no field traces, terminal readings, sampling gaps, save sequences, server exits, comparisons or summary flags to assess. Both revisit outcomes and the sealed control remain unmeasured. The synthetic results cannot establish field performance or validate the runner on Minecraft.

The test process exited. No field lock was acquired and no field server or walker launched. After exit, `bed.lock` was absent from the offline bed and TCP ports 25630 and 25631 had no listeners.

The local evidence directory `C:\Users\walte\.mc-player-offline\detour-eb67a60-20261212-2135` contains `dry.log`, `tests.log` (failure at line 225) and `SHA256SUMS.txt`. No field workspace or series transcript was created.
