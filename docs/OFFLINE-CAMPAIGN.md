# Offline campaigns: resumable, isolated long-running worlds (issue #452)

Status 2026-12-11: **the store is wired into the bed, opt-in.** `bed.js campaign create | run | stop | status | verify | cleanup | reset | destroy` creates a named world, resumes it segment by
segment and checkpoints it; without the word `campaign` every run is disposable exactly as before. Proven end to end on a real localhost 1.21.6 server by one smoke trial (below); read "Gaps" before trusting more.

A **campaign** is an optional, named, long-running offline world that can be stopped and resumed. A **checkpoint** is one unit of: the world folder, each agent's state folder,
the clock, the configuration and a provenance record (seed, profile, commit, versions: whatever #440 puts in artifact keys). Without a campaign name, behaviour is unchanged.

Code: `tools/offline/lib/campaign.js` (the store and its API), `campaign-fs.js` (safe copy, hash, delete), `campaign-lock.js` (one writer), `campaign-identity.js` (reads
`level.dat` and the saved player), `campaign-run.js` (a segment: resume or start, verify, save, stop request), the hooks in `lib/runner.js` and the `campaign` command in `bed.js`.
Tests: `test/offline.campaign.test.js` (store, 25 tests) and `test/offline.campaign-run.test.js` (segments, keys, locks, CLI guards, 10 tests); both use synthetic temp folders only (no server, no Minecraft, no network).

## Layout

```
<bed>/campaigns/                         MC_OFFLINE_DIR or ~/.mc-player-offline, outside every checkout, never Walter's game folders
  .mc-offline-campaigns.json             root marker: the store only deletes inside a root that has it, and never adopts a folder somebody else filled
  <name>/
    campaign.json                        id, epoch, world identity (seed, game version, level name), agents (id -> offline username), config, limits, pins, nextSeq
    status.json                          ready | suspended (why, which operation, when)
    campaign.lock                        one writer: { pid, host, token, purpose, at }
    restore-intent.json                  only while a restore is swapping folders
    segment.lock, segment-open.json      one running segment (bed.js campaign run); stop-request.json = an orderly stop was asked; segments.jsonl = the log of every segment
    checkpoints/
      000001/ manifest.json, world/..., agents/<id>/...      a finished checkpoint (renamed into place whole)
      .tmp-<seq>-<hex>/                                       a save in progress or killed
      .corrupt-000002/                                        a checkpoint that failed verification, set aside, never silently deleted
```

A checkpoint exists only when its folder has the six-digit name; that rename is the commit. The manifest lists every file with size and sha256, the clock, the identity of the world
and of each agent, the config and its fingerprint, the provenance, and a digest over the file table.

## API (`createStore(opts)`)

`createStore({ root?, bedDir?, limits?, worldUp?, freeBytes?, now?, pollMs?, lockWaitMs?, liveAccounts?, onStage? })`. Everything is synchronous and returns `{ ok: true, ... }` or
`{ ok: false, code, reason }`; expected refusals never throw. Only a root inside a live game folder throws, at construction.

| call | what it does |
| --- | --- |
| `create(name, { world: { seed, gameVersion, levelName? }, agents: [{ id, username }], config?, agentStateVersion?, limits? })` | records the identity once; refuses live account names (OzoGo444, Smeo444 and any entries in liveAccounts) |
| `save(name, { worldDir, agents: { <id>: dir }, identity: { agents: { <id>: { username } } }, clock?, config?, provenance?, label?, pin? })` | verifies, copies to `.tmp-*`, hashes, snapshot-checks, renames into place, applies retention |
| `restore(name, { worldDir?, agents?: { <id>: dir }, seq?, identity?, config?, allowConfigChange? })` | newest checkpoint that verifies (older when one is corrupt); stages beside each target, swaps all together; returns `{ seq, clock, config, provenance, skipped }` |
| `latest`, `info`, `list`, `usage`, `verify(name, { seq?, deep? })` | read only, no lock, no world check |
| `pin` / `unpin(name, seq)`, `prune(name, { dryRun? })` | retention controls |
| `recover(name)` | removes killed saves' `.tmp-*`, undoes an unfinished restore, sets shallow-corrupt checkpoints aside |
| `cleanup(name)` | `recover`, plus deletes `.corrupt-*` and applies retention; reports unknown files, never touches them |
| `reset(name, { confirm: name, world?, config? })` | forgets every checkpoint; epoch + 1 (old ones can never be restored into the new timeline); optional new world identity |
| `destroy(name, { confirm: name })` | removes the campaign folder |
| `campaignFromArgs(argv, env)` | `--campaign <name>` or `MC_OFFLINE_CAMPAIGN`; `null` means disposable |

Codes: `invalid-name`, `invalid`, `no-campaign`, `exists`, `locked`, `suspended`, `live-account`, `live-path`, `unsafe-root`, `unsafe-source`, `missing-source`, `not-a-world`,
`identity-unreadable`, `world-identity`, `agent-identity`, `agent-missing`, `unknown-agent`, `invalid-clock`, `clock-regress`, `changed-during-save`, `too-large`, `campaign-budget`,
`total-budget`, `disk-low`, `disk-unknown`, `too-many-pins`, `schema-newer`, `schema-older`, `agent-state-version`, `config-changed`, `stale-epoch`, `wrong-campaign`,
`target-not-ours`, `target-overlap`, `no-valid-checkpoint`, `no-such-checkpoint`, `corrupt`, `confirm`, `lock-lost`, `error`.

## What the rules do

* **Orderly shutdown and interrupted saves.** A save is copied into `.tmp-*` and renamed only after the manifest is written, so a kill at any point leaves the previous checkpoint
  intact; the next operation removes the leftover. Tested by throwing at four points of a save, after the rename but before `campaign.json`, and by killing a real child process
  mid-copy (its dead pid makes the lock stale at once).
* **Identity.** The world's seed, game version and level name are read from `level.dat` itself and must equal what the campaign recorded (`identityCheck: 'caller'` trusts the
  caller instead, is recorded as such in the manifest, and is for fixtures only). Each agent is saved and restored under its registered offline username. Restore checks the
  manifest again (campaign id, epoch, world, agent-state version, config fingerprint).
* **Version compatibility.** `schema` newer than this code: refused, never written over. Older than the oldest supported: refused (no migrations exist yet). The agent-state
  format version is a campaign property; a mismatch is refused. A config change is refused unless the caller says `allowConfigChange`.
* **Isolation.** One folder per campaign; a restore only replaces folders that are empty or carry our `.campaign-target.json` marker with the same campaign id, kind and agent id,
  so it cannot overwrite another agent's folder, another campaign's, or a stranger's. Agents are stored under `agents/<id>/` and restored one by one.
* **Retention and disk.** Keep the newest `keep` (default 5) plus at most `maxPins` (3) pinned; the newest good checkpoint is never dropped. Limits per checkpoint, per campaign, in
  total, and a free-disk floor (default 5000 MB, the bed's own). When the campaign budget needs room, the oldest unpinned checkpoints go *before* the copy; if even that is not enough,
  the save is refused and nothing is deleted. A statfs failure refuses the save.
* **Locking.** Exclusive creation admits one writer. A separate exclusive recovery guard serializes stale cleanup. Under that guard, verify the token and dead local PID again before unlinking. Recheck ownership before commit.
* **Suspension.** Every writing operation asks `guard.worldUp` first (Walter's game or a playing live bot) and again between files and before the commit. It stops, removes its
  half-written folder, records `status.json: suspended` and returns `suspended`; the next successful operation clears it. Read-only calls keep working.
* **Safe cleanup.** Deletion is only ever of a path strictly inside a known root and of a name the module gives its own leftovers; links and junctions are dropped, never followed;
  unknown files are reported, not removed; `reset` and `destroy` need the campaign's name as confirmation; `destroy` refuses a store root that lacks its marker. Sources with
  links, account files (`auth-cache`, `*.key`, `bot.local.env`, `lan-port.txt`, `launcher_accounts*.json`, `*.pem`, `.env`) or in `.minecraft`, `saves/`, `MC-Player-live` are refused.

## How a campaign run works (wired 2026-12-11)

```
bed.js campaign create NAME --scenario S [--set legacy|dev --world ID] [--bot ozo|smeo]
bed.js campaign run NAME [--commit REF | --dir PATH] [--minutes N | --scale X] [--bot-random-seed N] [--allow-config-change] [--keep]
bed.js campaign stop NAME      (or Ctrl+C / SIGTERM in the running process)
bed.js campaign status [NAME] | verify NAME | cleanup NAME | reset NAME --confirm NAME | destroy NAME --confirm NAME
```

* **create** records the identity once: seed and terrain of the chosen world (never the held-out acceptance set), game version 1.21.6, level name `world`, the agent (`ozo` -> offline account `OzoOffline`, never a live name),
  and the config the store fingerprints: `{ scenario, fixture hash (the exact stage), world spec, bot }`.
* **run = one segment.** It takes the bed lock, the preflight (game closed, memory, disk, ports) and the 30 s guard like any run (`--ignore-world` is refused), then the campaign's `segment.lock` (one segment per campaign; a dead
  owner's lock is stale at once and the leftover `segment-open.json` is logged as an interrupted segment: its progress after the last checkpoint is gone).
  * **No checkpoint yet** (first segment): the scenario's stage is built exactly as in a disposable run, on a world started with the campaign's fixed seed (only in campaign mode; disposable worlds keep a random seed).
  * **A checkpoint exists:** `store.restore` puts the newest verified checkpoint's world into the bed's `server/world` and the bot's state into a staging folder (never over a folder that is not empty and not ours); the server starts
    on it and is frozen at once. **Nothing of the stage is rebuilt**: no stage commands, no mob kill, no timed `after` commands, no `clear`/`give`/`tp`/`time set`/`spawnpoint`. The bot's saved memory replaces the seed files of its fresh
    folder (`brain/state`, and the brain's shared files, which a campaign keeps inside it at `brain/state/campaign-shared` so they travel too); `profile.json` and `zone.json` stay what the bed wrote (they belong to the code and the arena and are
    not saved). A campaign that had checkpoints but has no valid one **is never started over**: `no-valid-checkpoint` until `campaign reset` starts a new timeline on purpose.
  * **First moment of a resume** (bot joined, world still frozen): the run compares the bag with `playerdata/<uuid>.dat` of the restored world, the game time with the checkpoint's (it may be later by the few ticks the server ran before the freeze,
    at most 6000), and the arena's block counts with those recorded at the previous stop. The result is `campaign.resume` in `result.json`; a mismatch exits 1 before play resumes and leaves the previous checkpoint intact. The map identity uses the campaign ID and epoch so it survives resumes and changes on reset.
  * **Stop.** When the minutes are up, or `campaign stop` / a signal asks, the bot is killed, the server stopped (world flushed) and the checkpoint saved: world, bot state, clock (from `level.dat`, plus the wall-clock play time carried on),
    config and provenance. The save comes **before** the judging. If it cannot be saved (disk, suspended, lock) the world is kept in `runs/<id>/unsaved-world` with the bot folder, nothing is deleted.
  * **Judging.** The scenario's checks describe its own start, so only a first segment is judged by them; later segments end as `outcome: campaign-segment` with `pass: null`.
* **Provenance** (in the manifest, `result.json` and each checkpoint): campaign id and epoch, checkpoint resumed from, segment number, code commit/label/dirty, bot profile hashes, dependency versions, bed version, scale, bot random seed,
  condition and run keys, deaths, the bag and block counts at stop, the stop reason. The campaign's `segments.jsonl` lists every segment with its outcome.
* **No cache reuse.** A campaign run never goes through `cachedOrRun`, never touches `run-cache.jsonl`, `results.jsonl` or `verdicts.jsonl`, and `CACHEABLE` refuses any manifest that carries `campaign` (and `campaign` is part of the
  condition key, so no key can equal a fresh run's). `--campaign` on `run`, `compare`, `baseline` and `scheduled` is an error, not ignored.

### Smoke trial (2026-12-11, this machine, game closed, commit 4488f44, one throwaway campaign `smoke-452-a`, since destroyed)

Scenario `grove-fresh-start`, legacy world (seed 7), bot Ozo, Java 21 server on 127.0.0.1:25630.

| segment | what happened | evidence |
| --- | --- | --- |
| 1 (2 min, new world) | stage built, bag empty at the start, ended after 123 s with 4 oak logs | checkpoint 1 saved: 6.2 MB, 90 files, clock 2364 ticks, level.dat seed 7 / 1.21.6 / "world" |
| 2 (resume 1, `campaign stop` after 43 s) | resumed; bag `oak_log:4` equal to the saved one, clock 2370 vs 2364 (+6 ticks), terrain counts equal, no stage rebuilt; stopped on request, 10 s later checkpoint 2 | bag at the end: crafting table, pickaxe, sticks, planks, ladders (it used the logs: the state really continued) |
| 3 (resume 2, 1 min) | same three checks pass again from the checkpoint a stop made; first sample position equals the last position of segment 2 | checkpoint 3 saved (8.6 MB), `campaign verify`: all three checkpoints hash clean |

`run-cache.jsonl` (3 lines), `results.jsonl` and `verdicts.jsonl` were not touched. No other trial or live game was running; the bed lock was held throughout and released.

## Gaps (honest list)

* **One short smoke trial, not a soak.** Three segments of 1 to 2 minutes on one scenario and one world, one machine. Nothing yet about multi-hour campaigns, many checkpoints, retention under real sizes, the dev worlds with hills, or Smeo.
* **Checkpoints only at the end of a segment.** A segment that dies (server crash, bot never joined, the runner killed, Walter's game opening and aborting it) loses everything since the previous checkpoint; the log names it as interrupted or aborted. Periodic checkpoints would
  need the bot stopped, `save-off` + `save-all flush`, a copy and a restart; not built.
* **Aborted by the game opening means no checkpoint.** The store would refuse the save anyway (suspended), and the bed discards the world of an aborted run as it always did. The previous checkpoint is intact.
* **Only the `ozo`/`smeo` single-agent shape.** One agent per campaign, the account name is the bed's `OzoOffline` (the same for `--bot smeo`); two agents in one world (#461) are not wired.
* **The config is the scenario and the world, not feature flags.** A changed scenario file (its stage hash) is refused on resume unless `--allow-config-change`; the bot's own feature flags/env are not part of the config yet (they would be provenance only).
* **Terrain proof is the 96x96 arena's block counts**, compared exactly; leaves or grass that change in the second before the freeze could in principle show as a difference. None did in two resumes. Bag and clock checks are exact / bounded.
* **The Windows timing quirks of a large copy** (hashing, fsync) were not stressed: the worlds here are 6 to 9 MB.
* **`bed.js scheduled` does not call `store.cleanup`** for stale `.corrupt-*` folders; `campaign cleanup NAME` does it by hand.
* **`bedVersion` changed** (`lib/runner.js` is part of its hash): cached suites and runs of earlier bed versions are not reused, as with every runner change.
* **(older, still true)** The store was first tested with synthetic worlds; the level.dat reader was checked on a real 1.21.6 save before and again by the smoke trial above.
* **Quiescence is detected, not enforced.** `changed-during-save` compares file sizes and mtimes before and after the copy; a same-size write within the filesystem's mtime
  resolution would be missed. The caller must stop the server (or `save-off` + `save-all flush`).
* **Lock recovery limits.** A reused PID, unreadable owner, or crash while holding campaign.lock.recovery can delay recovery. Verify no writer or recovery process is active before manually clearing an abandoned lock. A live writer never loses ownership based on elapsed time.
* **Budgets are not transactional across campaigns.** The total-bytes and free-disk checks run once at the start of a save; peak use during a save is existing + new; a second
  campaign saving at the same moment is not counted. Quarantined `.corrupt-*` folders count against the budget until `cleanup`.
* **Eviction before commit.** To make room the oldest unpinned checkpoints are removed before the new one is copied; if that save then fails, they stay gone (the newest good one never is).
* **Cost.** Whole-file sha256 on every save and verify, no incremental copy, no compression; a multi-GB world will take minutes. Tests on this Windows machine take 35-50 s for the file
  (many small `fsync` and directory renames); that is the cost of the safety, not a hang.
* **No migrations.** Only schema 1 exists; the rejection paths for newer/older formats are tested by editing files, not by a real second version.
* **A restore crash is simulated in-process** (throws at three points); only the save has a killed-process test.
* **`guard.worldUp` itself is not exercised here** (it runs PowerShell); tests inject it. The default is the bed's own guard with the bed dir, as used by `runner.js`.
* **Not covered:** concurrent saves from two OS processes on one campaign beyond the lock race test; case-insensitive filename collisions across platforms; very long Windows paths;
  live-account aliases beyond OzoGo444 and Smeo444 unless provided through liveAccounts.

## Transferable lessons (the runner-side ones are in `docs/guides/hands-off-loop-guide.md`, "Stop and resume a long-lived world")

* A checkpoint is real only when one atomic step says so (a rename), and everything before that step must be safe to find half-done and delete.
* Resuming is the dangerous half of persistence: the proof is not "the files came back" but "the run's first moment shows the same bag, clock and terrain as the save, and none of the setup ran again". Make the harness check that itself and record it.
* A resumed run is a different experiment from a fresh run of the same seed. Put the campaign and the checkpoint into the cache key, and also refuse the cache outright: two defences for the mistake that would poison every later comparison.
* Never fall back to "start fresh" when a long-lived thing has history but nothing valid to resume; stop and make a person (or a deliberate reset) choose.
* Checkpoint before you judge: a bug in the scoring must not be able to lose the work.
* Verify identity from the artifact itself, not from the caller's say-so; keep the weaker mode, but write it into the record.
* A delete helper that checks "strictly inside this root" and "has a name only I give my leftovers" is cheap, and it is what makes a cleanup button safe to hand to an unattended loop.
* Never follow a link while copying or deleting (the project already lost 20 packages to a junction on 2026-11-11).
* Return refusals as data with a code; a loop can branch on `locked`, `suspended` or `disk-low`, and cannot branch on an exception message.
