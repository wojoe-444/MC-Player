# Played-save travel comparison

Development only. Run `node --test --test-concurrency=1 test/offline.played-route-pair.test.js` from the repository root. The test owns a disposable directory, constructs a synthetic retained campaign row and records an out-and-back walk with the production travel model. The world and player files contain synthetic bytes, including a bag. They are not playable NBT. No ledger, server, field session or model call is involved.

## What changes

A first-life reset can change home, goals, placement history, safety decisions and other learned memory together. Here both arms start with the entire played world, including player inventory, and the entire played state. Only the reset copy omits the canonical travel-network.json for campaign:learning470:1 and profile ozogo444. Empty directories stay in place. The placebo retains the network on both sides. This isolates availability of the whole network, including obstacle history, plans and route geometry. It cannot identify the contribution of a particular segment or establish a survival benefit.

## Contract

Use `fork(root, row, probe, placebo = false)` in a private, quiescent synthetic fixture. The trusted row pins the scheduled retained job, active ticks, try directory and study hashes for state, world and trace. The fixture supplies the same start, destination, wall time, bag and daylight to both decisions. The caller owns cleanup, including partial outputs after rejection. Existing contrast or placebo directories are never reused.

Await `audit(root, row, probe, placebo)` to repeat the checks from disk. Keep the returned evidence outside the pair. It includes the source and channel hashes, arm start hashes, probe and selected leg IDs. The production store opens each validated copy. Two synthetic plain failures exercise the production BOT_ROUTES shadow decision with detached writes. No movement occurs. The test expects a nonempty verified route on retained copies and no route on reset. This tests availability under the supplied conditions. A real bot could encounter different hazards, supplies, time or navigation failures.

## Later integration

Select a stopped, committed retained campaign checkpoint through the study ledger. Stage an isolated copy outside the study and verify its hashes against the trusted row. Validate real level identity, solo player NBT and inventory through the bed before deriving the probe. Keep build, flags, seed, clock constraints and probe opportunity matched. Recheck the source and each untouched input before use. Derive start.memoryFiles from each actual tree against the frozen baseline, retaining ordinary world memory in both. Supply separate disposable launch copies to the installer with BOT_ROUTES enabled equally. Record live starts, route use and outcomes separately, counterbalance order and include the identical-state placebo. Reject drift or unmatched starts before interpreting differences. Keep this comparison separate from full-reset scoring.
