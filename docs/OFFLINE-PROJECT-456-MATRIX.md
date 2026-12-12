# Solo project development matrix, 12 December 2026

**All eight development cases passed the unchanged judge across three revisions.** Both projects completed stocked, restart, shortage and detour controls. The four new runs passed 51 of 51 checks in 447.423 seconds combined. Both restarts exposed a gap in placement logging.

## Evidence and reproduction

Run `node tools/offline/bed.js project PROJECT MODE` once per row in the order below. The first four are retained results from [movement](OFFLINE-PROJECT-456-MOVEMENT.md) and [shortage and detour](OFFLINE-PROJECT-456-SHORTAGE-DETOUR.md). The last four ran serially for this report. Each manifest pins a clean checkout.

- A = `e81c329e93989102f430f3ed63c5bc9b7a5b9437`
- B = `dbad2eb79a4e298a5f05854db5f941f609ed2f1e`
- C = `73ca300b75d8888627e0c79c45a6e5a38834c90e`

Run directories are under `~/.mc-player-offline/runs/`.

| Revision | Project | Mode | Passed | Finish (s) | Condition key | Directory |
| --- | --- | --- | --- | --- | --- | --- |
| A | observatory | stocked | 12/12 | 176.112 | 0fac36a0e816219f | `project-8b004667-a143-41f9-8ac8-4333df843b00` |
| A | mining-base | restart | 13/13 | 62.309 | 64e43865dcb3f03f | `project-8083c260-476e-4d25-9bbd-ce454c984927` |
| B | observatory | shortage | 13/13 | 178.536 | 36cc02c605cbfb71 | `project-6073dbc3-253c-4809-971a-124dcd598e62` |
| B | mining-base | detour | 13/13 | 41.847 | 9f28c6bf07088f7e | `project-d47f2e3b-f797-4090-b3d7-1db82b8ea3e9` |
| C | observatory | restart | 13/13 | 181.706 | 33e9dbab3c0ce024 | `project-94d9edae-cfe3-463d-a8a3-9f238a105b9b` |
| C | mining-base | shortage | 13/13 | 47.903 | 3a09ae5282d39279 | `project-d0e8e849-3bd4-47dc-9dc3-465d92337a9d` |
| C | observatory | detour | 13/13 | 176.689 | d5c57dee9a1964bd | `project-ff8ad2ef-c4b6-4102-ba27-ce7f984107e4` |
| C | mining-base | stocked | 12/12 | 41.125 | 08481b4ab3b9dbde | `project-48cd0e76-b7a8-40ee-8e4b-3c1af005df4d` |

All three revisions have the same [project judge](../tools/offline/lib/project-trial.js) Git blob `8633bb7e27293ca44505ae01684c6c9e7fbd4608`. No diff under `tools/offline` from A or B to C. The manifest profile, dependencies, bed `e3c6f82de4-c29cf6b1b672`, world and limits agree across the eight runs. Windows, Node 22.23.5, OpenJDK 21.0.7, Minecraft 1.21.6, Mineflayer 4.39.0, lock hash `55a84d27d577`. For C, `NODE_PATH` and `MC_OFFLINE_MODULES` pointed to `C:/Users/walte/Downloads/MC-Player/node_modules`, and `MC_OFFLINE_VENDOR_MODULES` to `C:/Users/walte/Downloads/MC-Player/vendor/node_modules`.

[Guarded solo v1](PROJECTS.md#guarded-development-runs-for-456-and-460) used disposable localhost legacy flat worlds, world and bot seeds 7, fixed clear noon, mobs off, 900 seconds each. OzoOffline ran the autonomous solo hillclimber with projects and execution on, planner, briefs, proposals and forward model off. Each step log includes `project-solo`. Each run had a $0 budget and no paid calls. B's earlier lock refusal and skipped command produced no gameplay or score. The B report records the wait and retry.

## Independent checks

I compared the retained `manifest.json` and `result.json` setup against the scenario, regenerated graph approvals from the physical templates, and checked the raw action ledgers, step logs, flags and samples. The bed read the flushed world and server statistics before cleanup. The retained results include those checks and bounded field diagnostics. Raw worlds and staged checkpoints are no longer available for a second inspection.

Each setup used a distinct offline world, player `solo`, a granted Overworld permit at (0,64,0) and fixture approvals. Observatory scope `build-observatory=42hrul` covered the build with furnace at (-2,64,1). Base scopes `build-mining-base=1blocup` and `build-storage-room=191jxtu` accompanied the table at (-2,64,2) and storage at (1,64,2). Only shortage permits listed log sources. The stations and stone backings survived.

### Inventory and operation

The starting inventories match each exact kit. The observatory used 40 cobblestone, two logs yielding eight planks, 12 sand and two coal. The server counted 40 cobblestone, eight planks and 12 glass placed. All 90 cells including air matched. The glass at (2,66,2) had clear sky through y=319. The server checked the player looking up and the receipt recorded one clear-sky observation.

The base used 20 cobblestone, four logs yielding 16 planks and one raw iron. Eight planks made the chest. The server counted 20 cobblestone, eight planks and one chest placed. All 48 cells including air matched. The designated chest held exactly one raw iron in the save, with a receipt for one deposit from zero. All final sampled bags held just 64 bread, 64 torches and the starting tools.

The judge requires a matching world and player, a done checkpoint, a receipt for at least ten eligible seconds and at least eight seconds of independent server use. The final position samples agree with the observation sequences at (2,64,2), noon, health ≥16 and food ≥14. Sample times are rounded before the monitor checks the server. Use spans below come from the monitor.

| Case | Samples | Blocks / reversals | Use samples | First use (s) | Span (s) | Eligible (s) | Alert count at last cell | Omitted attempts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| observatory stocked | 227 | 43.99 / 3 | 14 | 166.212 | 9.900 | 10.124 | 10 at 4,64,0 | 39 |
| mining-base restart | 80 | 36.49 / 0 | 13 | 52.538 | 9.771 | 10.099 | 12 at 0,65,2 | 8 |
| observatory shortage | 230 | 45.52 / 4 | 15 | 167.845 | 10.691 | 10.121 | 10 at 4,64,0 | 40 |
| mining-base detour | 54 | 39.91 / 1 | 14 | 31.934 | 9.913 | 10.084 | 16 at 1,65,0 | 8 |
| observatory restart | 234 | 43.59 / 3 | 15 | 171.023 | 10.683 | 10.113 | 6 at 4,66,2 | 38 |
| mining-base shortage | 62 | 39.23 / 0 | 15 | 37.213 | 10.690 | 10.135 | 13 at 3,65,2 | 9 |
| observatory detour | 228 | 46.86 / 3 | 15 | 166.030 | 10.659 | 10.120 | 10 at 4,64,0 | 39 |
| mining-base stocked | 53 | 36.51 / 1 | 14 | 31.204 | 9.921 | 10.119 | 16 at 1,65,0 | 8 |

Whole-run path sums horizontal distances between adjacent samples. Reversals count successive headings with cosine below −0.5, ignoring moves under 0.15 blocks for headings. Missing positions reset both chains. Sampling misses some movement. Alert counts refer to exposed blocks in the flag, separate from server placement totals.

### Disturbances and evidence gaps

**Restart.** In each case the server detected a roof plank with (0,64,0) still air. Exactly one requested restart changed wrapper and brain, with no automatic or refused restarts. Only observations after reconnect counted. Both checkpoints still showed 0% at interruption. Both ledgers missed one plank and recorded the remaining placements after restart. The server totals, exact cells and bag changes support the interrupted build despite the incomplete ledgers.

- Observatory at 133.714 s, plank (2,66,5), wrappers 13480 → 14136, brains 25016 → 14140. Seven planks and 12 glass before and after the missing position at 134.5 s. Glass fell to ten by 140.6 s. The ledger locates 59 of 60 placements.
- Base at 12.959 s, plank (2,66,3), wrappers 22984 → 18208. Seven planks across the disconnect, six by 19.1 s. The ledger locates 28 of 29 placements. A placement delta mismatch at 24.6 s followed the recorded stone at (3,64,0). The picker spent 16.056 s in project-wait before resuming. The evidence cannot isolate which local check was stale.

**Shortage.** Both started without timber. The only digs in the matrix were oak logs at x = −15, y = 64. The observatory harvested z = −2, −1 at 7.2 and 9.6 s and had eight planks by 11.4 s. The base harvested z = −2, −1, 0, 1 at 7.0, 9.0, 11.5 and 13.8 s. Samples show 16 planks at 16.0 s, then eight plus a chest at 18.3 s. The chest was placed at 36.5 s. Permitted locations, ledger digs, saved air cells and server mining counts agree.

**Detour.** The runner staged 39 bricks at x = −8, y = 64–66, z = −6 through 6. All survived in both saves. At y = 64 the samples show both crossings around the positive-z end. They cannot reveal the intended route or the decision that changed it.

- Observatory barrier at 5.354 s from (−26.91, 0.50) in x,z. At 8.4, 9.2 and 9.9 s the player reached (−12.09, 5.50), (−8.30, 6.82) and (−6.63, 7.18).
- Base barrier at 6.870 s from (−25.93, 1.50). At 9.9, 10.7 and 11.4 s the player reached (−11.82, 6.50), (−7.85, 7.58) and (−5.11, 5.08).

**Flags and limits.** One medium `surface_blocks` alert per run ended on required cobblestone. Every recorded placement matched a distinct blueprint cell. The six uninterrupted ledgers reconcile fully. No deaths, high flags, out-of-scope digs, remaining shortages, scored stalls or reported field gaps. The attempt summaries omit the listed numbers of later entries, so intermediate retries remain possible. Join logs contain Node listener-count warnings. They do not establish a leak.

The four C clocks started at 09:49:29, 09:52:43, 09:53:42 and 09:56:49 UTC in table order. All exited 0 with the normal lock, preflight and periodic live-game guard. No overrides, guard stops, skips or retries in C. The bed charged 448 seconds. The staged bot folders, world, lock and recorded C server and wrapper PIDs were absent after the last run.

These are seeded, preapproved development examples with a focused picker. They demonstrate short functional use and recovery under the specified controls. They do not measure spontaneous selection, sustained output, every rule of play, graph-wide acceptance for [#456](https://github.com/wojoe-444/MC-Player/issues/456) or improvement on unseen tasks for [#439 R3](https://github.com/wojoe-444/MC-Player/issues/439). No held-out trials.
