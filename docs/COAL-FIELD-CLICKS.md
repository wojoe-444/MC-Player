# Coal survey: the two window clicks in the changed arm

The changed arm of the coal survey failed because of two outgoing `window_click` packets during Smeo's `board.teaching` task. The arm is `coal-field-changed-20261213-021957`, reported in commit `5b5981c`, `docs/COAL-FIELD-REPORT.md`. The field trace recorded no slot, mode or owner for either packet.

The most likely owner is the autopilot's fixed-hotbar sorter. That is an inference: no recorded field datum ties these two packets to it.

The original investigation below added bounded, redacted origin details to the field observer. A later diagnostic identified the sorter in a separate run.

## Follow-up fix

The diagnostic report at commit `198ac20` attributed four clicks during `board.teaching` to `S.sortHotbar`. Three were swaps and one was its trailing light resync. The original two clicks remain unattributed.

The sorter now checks the running scheduler task before each swap and again before refreshing. Completed swaps stand. A later pass reads the current slots. The sorter also skips the 500 ms after digging when Mineflayer could delay a hotbar click internally. The 12-second refresh skips active surveys independently. Both timers resume on their usual schedule when the task ends or is cancelled. Explicit equip and recovery calls remain available.

The offline click-origin tests exercise the real sorter and observer with a simulated inventory. With scheduler access withheld, the observer still catches the burst and the judge rejects it. With scheduler access, dispatch stops subsequent swaps and the trailing refresh. No new field run was performed.

## Original investigation

Evidence came from the saved changed and enabled run folders only. No game, live data or bed was used.

## What was observed

- **Timing.** Smeo's walk goal was recorded at 0 ms. The clicks followed at 187 ms and 320 ms (133 ms apart), while Smeo moved from x -6.9 to -3.6. The survey ended 2.8 s after the goal with `corrected`.
- **Server-side inventory order.** The runner samples the server's Inventory NBT, which lists items in slot order. Smeo's order changed from pickaxe, axe, shovel, sword, bread, torch to shovel, pickaxe, axe, sword, torch, bread. The change fell between the samples at 31.8 s and 36.8 s, the interval that contains the walk. Item counts did not change.
- **The same reorder in the enabled arm.** There, Smeo made the same change between 30.3 s and 35.5 s, outside the survey. Smeo's walk began between 21.3 s and 24.3 s and the survey lasted 4.9 s. No click was recorded.
- **Ozo.** Ozo's bag was reordered the same way in both arms, about 30 to 45 s after each client start. In the changed arm that was after Ozo restarted.
- **No combat.** Smeo saw no mobs (`mobs:0`). There were no fight entries and no gate log in the saved run.

## Inferred owner, and what the inference rests on

`brain/autopilot/skills.js` installs `bot._hotbarTimer`, which calls `S.sortHotbar()` every 30 s. The timer checks only for recent clicks, an open window, digging, placing, a held hands lease and combat. It does not check which scheduler task is running.

Each misplaced item costs one hotbar-swap click (mode 2), followed by a 120 ms sleep. After any move, `S.resyncLight` sends mineflayer's `_syncWindow` click, a no-op `window_click` on slot -999 in mode 5.

The new test drives the real `sortHotbar` on the field kit, starting from each of the nine selected hotbar slots. Only one start, slot 3 (the sword), produces exactly the server order seen in both inspected arms. That start sends four clicks about 125 to 135 ms apart: three swaps, then the resync.

The two recorded field clicks would be the last two of that burst if dispatch came between the second and third clicks. The observer records clicks only during the survey window, so earlier clicks were not kept.

The trace cannot confirm any of the following:

- the slot or mode of either click;
- Smeo's selected hotbar slot;
- a call stack;
- that the first two clicks happened just before dispatch.

## Other owners considered

- **The 12 s resync timer (`bot._resyncTimer` in the same file).** It sends one no-op click whenever nothing clicked in the last 3 s. One such click cannot produce a 133 ms pair or an inventory reorder. It could still put a single click into any future survey longer than a few seconds.
- **Ruled out by the 133 ms spacing:**
  - The `bot.equip` wrapper waits 350 ms between its resync and the equip.
  - The gate's blocked-click resync is a single click 100 ms after a blocked click, and nothing was logged.
- **Ruled out by the conditions:** combat's `organize`, the shield and armour steps, and crafting had no trigger.
- **Navigation does not send window clicks.** Navigation with `noLadders` and `pickupSignal` uses no equip path. `safehand.ensureSafeForMove` acts only on a lava bucket.

## What changed

`tools/offline/lib/coal-observer.js` is preloaded only in coal field clients. It gives each recorded `interaction`:

- `origin`: up to 8 code sites, as `function@repo/relative/file.js:line`. Frames outside the code root, including absolute paths, are dropped.
- `hotbar`: the selected slot.
- For `window_click`: `windowId`, `slot`, `mode`, `button` and the count of changed slots. Item stacks are never copied.
- `before`: on the first click in the window, the window clicks of the previous 3 s (at most 8), with the same fields and the task that was running.

Every packet is still written unchanged. The judge, the observer's window, the fixture and the saved runs are untouched. `join.js` is not modified.

`test/coal-field-click-origin.test.js` contains two tests:

- **The reproduction.** One starting slot gives the field order, with this click sequence and cadence.
- **The diagnostics.** A synthetic burst straddles dispatch. The test checks that the in-window clicks name `S.sortHotbar` and `light`, that `before` carries the two earlier swaps, that all four packets were written, that no absolute path or item data is kept, and that the judge still fails the arm.

## Why the original investigation left the sorter unchanged

The owner is reproduced but not observed. Holding the sorter during a survey would make the next survey pass without showing who sent the clicks. It would also change routine bot behaviour on an inference.

If the next survey's `origin` names `S.sortHotbar` or `light`, a narrow fix is to have the sorter and the light resync skip their turn while a declared no-interaction task (`board.teaching`) runs. A reflex or `hands` lease is the wrong tool, because it could delay eating or combat.

## Tests run

These ran serially, with `NODE_PATH` set to the shared `node_modules`:

| Test file | Tests passed |
| --- | --- |
| `coal-field-click-origin` | 2 of 2 |
| `offline.coal-field` | 5 of 5 |
| `offline.coal-field-audit` | 9 of 9 |
| `board.teaching` | 19 of 19 |
