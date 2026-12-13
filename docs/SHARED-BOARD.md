# The shared board: voluntary facts, requests, claims and expiring reservations (issue #462, roadmap #439 R4 Society)

Status 2026-12-11: **built and tested with local fixtures and real child processes; not yet run against a Minecraft server.** Depends on #441 (contracts) only for vocabulary, and on #461 (two agents in one campaign) for the wiring.
Base: main at 91cc122 (includes #482). Code: `brain/board/` (`model.js` rules, `store.js` journal and lock, `index.js` the bot's door, `meta.json`), `tools/offline/lib/board.js` (the bed's side), small hooks in
`tools/offline/lib/{runner,campaign-run,campaign}.js` and `bed.js`. Tests: `test/board.test.js` (14), `test/board.module.test.js` (5), `test/offline.board.test.js` (6), helpers `test/board.worker.js` and `test/board.module.worker.js`.

## What it is

A **world-scoped service**: one append-only journal per world that independent writers (processes) append to, and everybody can read. It holds only what a writer **chose to publish**:

| record | meaning | who may change it |
| --- | --- | --- |
| `fact` | a sentence the owner decided to say (`topic`, optional `item`, small JSON `body`) | its owner (retract) |
| `offer` | "I could give N of item" (`quantity`; `common: true` for something nobody owns, e.g. what is left in a shared chest) | its owner (adjust, retract) |
| `request` | "I would like item (N)"; claimed whole, one claimant at a time | its owner (retract) |
| `hold` | a **time-limited reservation** of units of an offer, or an exclusive **claim** on a request; it expires | its holder (renew, release); the target's owner (revoke, fulfil) |

**Explicit ownership.** Every record id is `<owner>/<lid>`; the journal line says which writer wrote it, the rules refuse anyone else's retract, adjust, renew, release, revoke or fulfil (`not-owner`). A writer cannot hold its own record
(`own-record`) unless the offer is `common`. The board names its writers in its header; any other name is refused (`unknown-writer`).

**Independent writers.** Each bot is a separate process that opens the board folder as its own writer and appends under an exclusive lock (`board.lock`, `O_EXCL`). The journal order is the arbitration: of two holds for the last unit
the one appended first wins, the other is told `insufficient` (with how many are left). Nothing coordinates the writers except the file.

**Expiry.** Records and holds carry `expiresAt` in the board's clock (the header says `tick`: the world's age). Past it a hold counts for nothing and the unit is free again; a record disappears from the view. The board clock is the largest
timestamp of any accepted event, so a writer with a slightly stale clock (the time packet is up to a second old) can never bring an expired hold back. A hold can be renewed (while live, at most 10 times).

**Idempotency.** Every write takes an `op` (a retry key, per writer). The same `op` with the same payload returns the first answer and writes nothing (`duplicate: true`), also from a new process after a restart; the same `op` with
a different payload is `op-conflict`. A write the rules refuse is not logged, so retrying it later with the same `op` is judged again. Releasing a hold that is already over is a no-op.

**A hold never grants permission.** Every hold answer carries `permission: false`; `bot._board.permission()` is always `{ granted: false }`, also for the holder of a fulfilled hold. `fulfil` is the owner of the target saying "I handed it
over"; it consumes the offer's units on the board and moves nothing in the world. The module has no way to open a chest, take an item or walk anywhere. The CLAUDE.md rules (ask first, no raiding, no piles, line of sight) are untouched.

**Private stays private.** `brain/board/model.js` and `store.js` require only `fs`, `os`, `path`, `crypto` (a test reads the source to prove it). The bot-facing module is given a clock and nothing else of the bot: the test passes a fake
bot behind a Proxy that records every property read, and only the clock and the listener hooks are touched; the bags, positions, blocks and chests the fake bot has are never read. A bot's own folders are byte for byte unchanged by
using the board, and private sentinels (a stock string in its world memory, a cave only it knows) never appear in the journal. What was not published is not on the board: another bot sees exactly the records published. Facts' bodies are
capped at 1 KB and refused if they look like a credential.

**Integrity.** Each line carries `prev` and `h = sha256(prev + canonical(line))`. A reader recomputes the chain; a mismatch marks the board `broken` from that line: it stays readable up to it and nothing more is written. A line that
verifies but breaks the rules (a forged `fulfil` by a holder) is **not applied** and is counted (`ignored`). A torn last line (a writer killed mid-append) is ignored by readers and removed by the next writer under the lock. A lock left by a
process that no longer exists (same machine) is recovered; a lock of a live process is never broken (`locked` after a short wait).

## How it is wired into the two-player offline campaign

```
bed.js campaign create NAME --scenario S --bot ozo,smeo --board     opt in (two bots only; one bot with --board is refused)
bed.js campaign run NAME                                            as before; the segment sets up, uses and saves the board
```

* **Opt-in, recorded in the config.** `--board` puts `board: true` into the campaign's config (and so its fingerprint). Campaigns without it have exactly the config, folders, environment, checkpoints and `result.json` they had.
* **One folder, outside both bots.** The segment's run folder gets `board/` beside `bots/ozo` and `bots/smeo`. `board.js prepare` creates it (header: the campaign's world id `campaign:<id>:<epoch>`, writers `ozo` and `smeo`, unit `tick`) or checks
  the restored one. The bed writes the header; a bot never creates a board.
* **Two variables per bot, nothing else.** `botEnv` adds `BOT_BOARD_DIR` and `BOT_BOARD_WRITER` (= the agent id). No credential, no private path and no other writable shared state is added (`assertBoardIsolated` fails the start if the
  board overlaps a bot folder, a bot would carry a path into it, a writer id is shared or wrong, or the board holds a sign-in/key file; `assertIsolated` still refuses credential-like variables).
* **Both processes get the same door.** `brain/board` is in the module list; with the two variables set it opens the board as that writer (the world id must match `BOT_WORLD_ID`), defines `bot._board` and says `hello` once per process with its pid (the hello's retry key is the pid plus a nonce made when the module first loads and retained across hot reloads, so a restart that gets a reused pid still says hello)
  after the world's first time packet. Without the variables it returns nothing and defines nothing: a single-player bot is exactly what it was. `BOT_BOARD=0` switches it off.
* **Checkpoints and rollback.** The store got a general `shared` folder bucket (`save({ shared: { board } })`, `restore({ shared: { board } })`, manifest `shared`, stored under `shared/board/`, restored by the same
  stage-verify-swap as the world and the agents, never over a folder that is not ours). So **the world, both bots and the board are one moment**: restoring checkpoint k gives the board of checkpoint k, and a segment that dies before it
  saves loses its board writes with everything else (the next run folder restores from the last checkpoint). The board lock is excluded from checkpoints. The board's clock is the world's age, which travels with the world, so expiry
  stays consistent through a stop, a resume or a rollback (wall-clock time spent offline does not expire anything).
* **Resume proof.** Before any bot starts, the restored board's sequence number, head hash and world id are compared with those recorded in the checkpoint (`board is the saved board`, one more check in `campaign.resume`).
  At the end: `campaign.board.atResume / atStop` (events, head, open records, active holds, per-writer events, hellos and pids), a shared check `shared board is reached by every bot and intact` (both writers said hello from their own
  process; the chain verifies, no event ignored). `bed.js campaign run` prints the board summary (`board.atResume`, `board.atStop`) and `result.json` keeps `campaign.board`.
* **Restarting one bot** leaves the board and the other bot alone; the restarted process says hello again (a test counts the hellos and pids). A killed bot's leftover lock is recovered, and the bed removes a dead owner's lock before saving.
* **What nothing does yet:** no planner, skill or chat line reads or writes the board. The bots *can* (`bot._board.offer(...)`), and the world-memory, journal and autopilot modules do not publish on their own. Using it to negotiate is #463;
  a joint build is #464. This keeps the free-time slot, the autopilot and Walter's chat rules exactly as they are.

## Evidence (this commit, local only)

All of it by `node --test` with `NODE_PATH` pointing at the main checkout's `node_modules`; no Minecraft server, no acceptance seed, no live state, no network.

| acceptance criterion | test | what it shows |
| --- | --- | --- |
| Two claims for the last material: one wins | `board.test.js` "race: three processes ... 12 offers" | 3 real node processes, released together by a start file, each reserve the last unit of 12 offers: exactly one winner per offer, every loser got `insufficient`, 12 active holds, journal verifies, 0 ignored. (The winners were not evenly spread: one run gave all 12 to one process, another 6/6: the first process to start tends to win the whole batch, so the test proves "never two", not "fair".) |
| | "race: ... 2 of 5" | 3 processes want 2 of 5 units: 2 win, the third hears `available: 1`; reserved 4, available 1. |
| | "race: two independent writers (Ozo and Smeo) ... COMMON offer" | the Ozo and Smeo writers race for the last unit of a common offer, the publisher included: one wins; the loser retries and gets it after the winner's hold expires. |
| | "race: two claims on one request" | one claimant at a time; expiry frees it. |
| Expired claims release | "expiry: ..." | held at 1099, free at 1299 after one renewal; renewing after expiry fails; the freed unit can be reserved again; records expire from the view; a writer with a stale clock cannot resurrect a hold; ttl bounds are enforced. |
| Retries are idempotent | "idempotent retries: ..." | three retries of one claim write nothing (`duplicate`); the same retry from a new process too; same op with another payload is `op-conflict`; one active hold per writer per target (a retry under a new op cannot hoard). Also `offline.board.test.js`: a pre-checkpoint op retried after a resume answers `duplicate`. |
| Private stock and unshared knowledge stay private | `board.module.test.js` "private stays private" | proxy bot: only the clock and listener hooks touched; both bot folders byte-identical afterwards; none of the planted private strings in the journal; the second bot sees exactly the two published records; board folder is outside both bot folders. `board.test.js` "never permission" asserts the library's `require` list. |
| A reservation never grants permission | "a reservation or a claim is never permission", `board.module.test.js` "a claim is not permission, seen from a bot" | every hold answer and listing says `permission: false`; `permission()` is no for owner, holder and a fulfilled hold; `fulfil` by a non-owner is `not-owner`. |
| Real concurrent writers, crashes | "a lock left by a process that died ...", "tamper and damage" | dead-owner lock recovered, live-owner lock respected, torn tail repaired, edited line breaks the chain and stops writes, forged event ignored and counted. |
| Both processes really get one scoped board | `board.module.test.js` "two bot processes ..." | two child processes with the environment `runner.botEnv` builds load the real `brain/board` module, say hello with their own pids, publish and see each other's records; wrong world, unknown writer, missing world id and `BOT_BOARD=0` leave `bot._board` undefined. |
| Checkpoint rollback | `offline.board.test.js` "checkpoint ...", "rollback ...", "a reset campaign ..." | board saved under `shared/board`, no lock in the manifest, restored identical (same head hash) into a fresh run folder, tampered/reset/missing board fails `board is the saved board`; a dead segment's writes vanish; restoring checkpoint 1 gives the board of checkpoint 1 (the later hold is gone); a reset campaign (new epoch) refuses the old board. |
| Isolation, no credentials, single player unchanged | "environment ...", "opt-in ..." | exactly two board variables per bot; credential-like variables not passed; assertions fail for shared writer, board inside a bot folder, a private path into the board, a secret file in the board; a campaign without `--board` has the same config keys, env and manifest as before; `--board` with one bot is refused (store and CLI). |

Full suite (`node scripts/run-tests.js`, NODE_PATH to the main checkout's node_modules): 260 of 261 files passed; the one failure, `fix-step-stone-handover.test.js` ("a hand-over whose walk moved the bot close ..."), is a timing test unrelated to this change: it passes alone and in a rerun with the offline and board files here (21 of 21), and it also failed once when run standalone in the main checkout at 91cc122. The campaign, agents and campaign-run suites (62 tests) passed unchanged after the store and runner edits.

## Gaps and limits (honest list)

* **Not run against a real server.** The runner wiring (`runner.js` board lines) is exercised through its helpers, `botEnv` and the campaign store, not by a two-bot segment on a localhost 1.21.6 server; that smoke trial still has to be done, and
  `bedVersion` changes with `runner.js`. The `bot.time.age` clock and the `time` event are the mineflayer behaviour assumed, not observed here.
* **Trust is cooperative, not cryptographic.** Both bots are our code. The writer id comes from the environment; a process that bypasses the module could append lines in the other's name (the rules refuse acts that are illegal for
  the claimed writer, but cannot tell who really wrote a line, and an attacker can recompute the hash chain). The chain detects accident and edit-in-place, not a determined forger. There is no per-writer file or signature.
* **The lock is advisory and local.** Stale-lock recovery needs the same machine and a dead pid; a reused pid, a live but stuck holder or a network drive are not handled. A holder paused for longer than the waiting writer's `lockWaitMs`
  (8 s) makes that writer get `locked`; callers should retry with the same `op`.
* **Whole-journal replay on every write** (reads are incremental): fine for the caps (20,000 events, 4 MB, 200 open records and 20 active holds per writer); there is no compaction, so a full board refuses writes (`full`) until a new one is made.
* **Clock.** `tick` time stops while the server is frozen and with `/tick freeze`; an `ms` unit exists in the model but nothing uses it. Two bots read the world age from time packets that can lag by a second; the board's monotone clock hides it
  but a reservation can be up to ~1 s shorter or longer than asked. A bot with no time packet yet gets `no-clock` and writes nothing.
* **Nothing consumed the board when this was written.** #463 now does (`brain/negotiate`, docs/NEGOTIATE.md), opt-in with `--board --negotiate`; no shared build yet (#464). A claim does not make the other bot leave an item alone; the only enforcement is that the board says so.
* **`fulfil` is a statement, not a transfer.** Nothing checks that an item really changed hands or that the owner really had the stock; "private stock" is private precisely because the board cannot verify it.
* **One `common` rule is a convention.** Who may declare something common (nobody owns a shared chest) is not checked.
* **Races were tried with 3 real processes and 12 rounds, not a soak.** The first process to start tends to take the whole batch, so contention was lighter than a game would produce; `board.worker.js` is the tool to push it harder.
* **`campaign.js` shared bucket is generic but only the board uses it**; checkpoints made before this change restore with an empty board (a new one is made and the resume check notes it).
* **Windows only exercised.** Locking and rename behaviour on Windows (this machine); POSIX paths are the same code but were not run.

## Transferable lessons (also in `docs/guides/hands-off-loop-guide.md`)

* Make the order of writes, not the clocks of the writers, decide a race: one total order (an exclusive lock around an append-only journal) is simpler and checkable than comparing timestamps from two machines.
* Replay the rules over the journal instead of trusting the lines: a forged or buggy writer then costs an `ignored` counter, not a wrong board.
* Put the shared thing into the same atomic unit as the state it describes (here: the checkpoint), or a rollback leaves reservations for a world that no longer exists.
* Give shared state its own door with the least it needs (a clock and a writer id), and test the *absence* of access (a recording proxy), not just the presence of a feature.
* A "claim" that looks like permission becomes permission by habit. Put `permission: false` in every answer and test it.
