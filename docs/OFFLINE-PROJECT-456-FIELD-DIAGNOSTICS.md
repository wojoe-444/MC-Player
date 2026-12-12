# Field diagnostics for solo construction trials (#439, #456)

The two [solo field trials](OFFLINE-PROJECT-456-FIELD-TRIALS.md) failed, and part of the explanation came from files that cleanup then deleted: the saved world, the project checkpoint, the bot's journal and its safety log. The retained `result.json` listed the blocks that were *expected* in each wrong cell but not what was there. It counted chest placements but did not say where the chest went. It reported out-of-scope mining, but not which step was running at the time.

Each guarded project trial now keeps a bounded, redacted summary in `result.json` under `project.field`. The runner writes it after both the bot and the server have stopped and before cleanup. It explains failures without scoring them.

## What it keeps

| Section | Contents | Main basis |
| --- | --- | --- |
| `cells` | Each wrong cell's position, expected block, block found and kind (`missing`, `obstruction`, `wrong-material`, `unknown`). For an occupied cell it adds whether the bot placed that block, when, the step running at the time and any lighting entry for that cell in the safety log. | world, ledger, bot-log, timing |
| `protected` | Designated storage, table or furnace and the fixture's own blocks near the site, such as the canopy backing. Each entry records what is there, whether it is intact and whether the bot dug it. | world, ledger |
| `chests` | Every chest within 48 blocks of the origin. Each entry records whether it is the designated chest, its item counts, whether the bot placed it and the step running at the time. | world, ledger |
| `items` | For each required material, the amount still needed by the wrong cells, the amount carried in the last server sample and the amount craftable from it (logs to planks, sand plus coal to glass). It reports the deficit and counts occupied cells separately. Clearing an occupied cell needs digging, which the permit does not allow. | server |
| `placements` | Server counts of items used, ledger locations (`blueprint-match`, `blueprint-wrong`, `site-other`, `elsewhere`), a reconciliation that marks counted placements the ledger did not locate, and `ledgerComplete` | server, ledger |
| `mining` | Each unapproved dig or retrieval, with its area (`fixture`, `site`, `below-site`, `approved-source`, `elsewhere`) and the step running at the time. It includes the first such dig, counts by step and area, the last project report before the first dig and a block-by-block comparison of server mining counts with ledger digs. | ledger, timing, server |
| `lifecycle` | Supervisor events, numbered by wrapper. It counts requested, automatic and refused restarts separately and lists numbered brain lifetimes. It also records the interrupting lifetime and progress, the checkpoint writer's lifetime, status, progress and node states, site placements before and after the restart, and completion as seen by the server and as recorded in the checkpoint. | server, bot-log, ledger |
| `use` | Server observations, first observation time, longest observed use, the bot's receipt (`got`, `liveMs`, `skyOpen`, `pending`), project attempts reduced to codes, the sky column above the viewing glass and designated storage contents | server, bot-log, world |
| `gaps` | Unavailable sources: `world`, `ledger`, `journal`, `safety-log`, `checkpoint`, `brain-lifetimes`, `steps`, `server-stats` | |

### Basis labels

Each conclusion names its basis, so a coincidence is not presented as a cause.

* `world` comes from the saved world read after shutdown. The bot does not supply this evidence.
* `server` comes from server statistics and the runner's 750 ms server samples.
* `ledger` comes from the bot's own provenance record (`bot-shared/ledger`). It identifies which blocks the bot placed or dug, but it is self-reported and may be incomplete; see below.
* `bot-log` comes from the bot's safety log, journal, join log or project checkpoint. These are claims by the bot about its own activity.
* `timing` means only that something happened while a step was running, measured from that step's start. It is never a cause. Steps such as automatic lighting run alongside the picked step.
* `inferred` is used only for retained folders. A cell was verified as air at staging and has no ledger record, so it was probably not changed by the bot.
* `missing` means the data was unavailable.

## What it never does

* **The judge is unchanged.** `project-trial.js` `score` and the required checks in `project-comparison.js` are untouched. The summary is not a check and cannot affect `pass`, `outcome`, comparison rows or promotion.
* **It never reaches the bot.** It runs after the bot process has ended and the server has stopped. It writes only to `result.json` in the run folder, and cleanup then removes the bot folder. The bot cannot read any of it.
* **It applies to project trials only.** Default, scheduled, comparison and campaign suites are unaffected. Only the existing single-project and project-compare commands can create project trials.
* **It is bounded.** Lists hold at most 48 entries, or 12 to 24 for some sections, and report how many entries were truncated. The whole summary stays under 48 KiB. Input files over 4 MiB are skipped, except that the newest 4 MiB of the safety log and join log are read. The reader opens at most four ledger files and the three most recent journal days.
* **It is redacted.** It keeps no usernames, file paths, world IDs, process IDs, chat or free text. Project reports are reduced to fixed codes such as `occupied-cell`, `placed`, `missing-item` and `unclassified`. Block and step names must look like IDs. Coordinates are kept only within 96 blocks of the origin, inside the disposable fixture world. Lifetimes are numbered and do not include PIDs. Run timestamps are expressed in seconds from the start of the run.

If diagnostics fail, the result records `{ version: 1, error: 'unavailable' }` and the run continues as before.

## Reading retained folders

`node tools/offline/project-field.js RUN_DIR [...]` prints the same structure from a folder retained before this change. It only reads the folder. The world, checkpoint, journal and safety log are gone, so those parts are listed as gaps. Wrong cells come from the judge's expected list. Their contents come from the ledger, or are marked `inferred` if the ledger has no record for the cell. A placement count that the judge did not retain is omitted rather than reported as zero.

Both 12 December runs were read this way without modification. Their directory listings, sizes and timestamps were unchanged. The re-read added the following facts to the [field trial record](OFFLINE-PROJECT-456-FIELD-TRIALS.md):

* **Mining base, out-of-scope mining:** the first unapproved dig was the fixture's canopy backing stone at (2,66,4), 23.4 s into the run. It happened 1.4 s after the `stone` step started, which followed `restock`. Of 30 unapproved digs or retrievals, 28 occurred during `stone`. The other two occurred during `furnace`: one stone dig and retrieval of the bot's crafting table at (-9,54,4). The ledger matched every server mining count: 17 stone, 9 dirt, 3 grass and 1 crafting table. These are timing coincidences. They do not prove which code decided to dig.
* **Mining base, chest location:** the bot placed the chest at (-28,64,3), near home, 81.4 s into the run, 0.2 s after the `storage` step started. This timing makes the general storage chore a likely candidate, but it is not proof. The server's single chest-placement count could not show the location.
* **Mining base, obstruction:** the bot placed the torch at the (2,64,3) wall cell 18.3 s into the run, 0.3 s after `project-solo` started in the replacement process. The safety log was gone, so the earlier report of automatic lighting at that cell remains the only source attribution.
* **Mining base, missing ledger record:** the server counted two plank placements, while the ledger recorded one. The ledger shows no placement at (2,66,3), the first roof plank that triggered the restart. The ledger flushes every 5 s (`brain/ledger/config.json`), and the restart uses a forced `taskkill /F`. The missing record is consistent with buffered records being lost when the first lifetime was killed. Therefore the ledger's figures of 0 site placements before restart and 1 after are flagged `ledgerIncomplete`. The final stop can lose the last few seconds of records for the same reason.
* **Observatory, obstruction:** the bot placed the torch at the (4,64,4) wall cell 141.6 s into the run, while `project-solo` had already been running for 135.6 s. The safety log was gone, so automatic lighting is still plausible but not shown. The ledger located all five plank and three glass placements counted by the server.
* **Deficits:** the observatory needed three planks and carried one, with no logs, leaving a two-plank deficit. Glass (9 of 9) and cobblestone (40 of 40) were sufficient. One cell was occupied. The mining base lacked a chest and 14 planks: six for cells and eight for a new chest. It had 22 cobblestone against 20 required. One cell was occupied.

## Reproduction

Base a52c5fa, Node 22.23.5, Windows. The tests used no server, network, model or paid calls.

```powershell
$env:NODE_PATH = (Resolve-Path -LiteralPath './node_modules').Path
node --test test/offline.project-field.test.js test/offline.project-trial.test.js test/offline.project-comparison.test.js
node tools/offline/project-field.js $HOME/.mc-player-offline/runs/project-3eb2718f-c5c6-43b1-9e1f-c8ca55e5693f $HOME/.mc-player-offline/runs/project-6675fd9b-e8f9-4d03-80af-7c2a9d9eec8f
```

The nine synthetic tests check:

* actual obstruction identity and source;
* wrong material;
* protected cells and fixture digs;
* chest location separately from counts;
* deficits;
* mining by step and area, and reconciliation with server counts;
* lifecycle counts and lifetimes;
* a ledger made incomplete by a killed process;
* planted private strings in every input;
* timing and missing-data fallbacks;
* a world reader that returns nothing;
* approved timber in `shortage`;
* the byte limit with 5,000 digs and 3,000 reports;
* reason codes;
* read-only collection, with file hashes and timestamps compared before and after;
* read-only reads of retained folders.

The existing simulated runner test now checks that:

* diagnostics appear beside unchanged checks in the saved result;
* the result contains no world ID, temporary path or account name;
* diagnostics read the disposable journal before cleanup.

If the runner stops reading the bot folder, two tests fail.

## Still unproven

* **No new Minecraft run.** No live run has used this code. The live adapter reads the world, chest block entities, journal, safety log and checkpoint only in simulations. Real files may contain shapes those simulations missed.
* **Missing ledger records.** The ledger is the only record of where the bot placed or dug blocks. A forced kill can lose up to 5 s of records. Reconciliation with server counts reveals missing placements and digs by count, but not their locations.
* **Step timing is not causation.** Concurrent safety behaviour such as lighting is attributed only when the safety log names the cell. Other concurrent placements remain timing evidence only.
* **Limited chest scan.** Chest detection checks 36 chunks around the origin. Chests farther away are not seen.

## Transferable lesson

Before cleanup deletes the scratch state of a failed run, decide which questions the failure will raise. Record each answer with its basis in a small, bounded and redacted summary. Use a world count to show that something happened and the actor's ledger to show where. Treat a running step as a coincidence. Reconcile self-reported records with independent counts, because a forced kill can make the record incomplete when it matters most. The reconciliation applies to any agent with buffered logs; the Minecraft-specific details here are the ledger and block names.
