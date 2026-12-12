# Offline campaigns: resumable, isolated long-running worlds (issue #452)

Status 2026-12-11: **persistence foundation only.** The store, its safety rules and its tests exist; nothing in `bed.js` or `lib/runner.js` calls it yet (that waits for #440's
runner changes). Every scenario run is still disposable. Read "Gaps" before trusting any of this.

A **campaign** is an optional, named, long-running offline world that can be stopped and resumed. A **checkpoint** is one unit of: the world folder, each agent's state folder,
the clock, the configuration and a provenance record (seed, profile, commit, versions: whatever #440 puts in artifact keys). Without a campaign name, behaviour is unchanged.

Code: `tools/offline/lib/campaign.js` (the store and its API), `campaign-fs.js` (safe copy, hash, delete), `campaign-lock.js` (one writer), `campaign-identity.js` (reads
`level.dat`). Tests: `test/offline.campaign.test.js` (25 tests, synthetic temp folders only; no server, no Minecraft, no network).

## Layout

```
<bed>/campaigns/                         MC_OFFLINE_DIR or ~/.mc-player-offline, outside every checkout, never Walter's game folders
  .mc-offline-campaigns.json             root marker: the store only deletes inside a root that has it, and never adopts a folder somebody else filled
  <name>/
    campaign.json                        id, epoch, world identity (seed, game version, level name), agents (id -> offline username), config, limits, pins, nextSeq
    status.json                          ready | suspended (why, which operation, when)
    campaign.lock                        one writer: { pid, host, token, purpose, at }
    restore-intent.json                  only while a restore is swapping folders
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
| `create(name, { world: { seed, gameVersion, levelName? }, agents: [{ id, username }], config?, agentStateVersion?, limits? })` | records the identity once; refuses live account names (default `OzoGo444`) |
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
* **Locking.** `wx` create, stale when the pid is dead or the lock is 4 hours old, taken over by renaming it away; release only by the token that took it; the owner re-checks the
  lock just before the commit rename.
* **Suspension.** Every writing operation asks `guard.worldUp` first (Walter's game or a playing live bot) and again between files and before the commit. It stops, removes its
  half-written folder, records `status.json: suspended` and returns `suspended`; the next successful operation clears it. Read-only calls keep working.
* **Safe cleanup.** Deletion is only ever of a path strictly inside a known root and of a name the module gives its own leftovers; links and junctions are dropped, never followed;
  unknown files are reported, not removed; `reset` and `destroy` need the campaign's name as confirmation; `destroy` refuses a store root that lacks its marker. Sources with
  links, account files (`auth-cache`, `*.key`, `bot.local.env`, `lan-port.txt`, `launcher_accounts*.json`, `*.pem`, `.env`) or in `.minecraft`, `saves/`, `MC-Player-live` are refused.

## Integration points for the runner (once #440 lands)

None of this is wired. Suggested wiring, all behind `--campaign <name>` so the default stays disposable:

1. `bed.js`: `const camp = campaignFromArgs(); if (!camp) -> exactly today's path`. Create the store with the bed's `guard` (already the default `worldUp`).
2. `runner.js` start: today it deletes `serverDir/world` for a fresh flat world. In campaign mode, call `store.restore(camp, { worldDir: serverDir/world, agents: { <id>: botDir/brain/state }, identity })`
   instead of `rmSync` + scenario build, or `store.create` plus the scenario build when `no-valid-checkpoint` (first run). Restore returns the clock to hand to `time set` and the config to compare.
3. `runner.js` end (after `srv.stop()`, which flushes the world): `store.save(camp, { worldDir, agents, identity, clock, config, provenance })`, where `provenance` is #440's
   run record (seed, terrain, profile, dependency versions, time limit, repeat index) and `config` is the feature-flag set. Periodic saves mid-run need `save-off` + `save-all flush`
   over RCON first (the store detects a changing world but cannot quiesce one).
4. `cleanup()` of a campaign run must skip the world and bot folders it just saved to a campaign (they may be deleted afterwards as today; the checkpoint is the copy).
5. `bed.js status`: `store.usage()` and `store.info(name)`; `scheduled` should call `store.cleanup(name)` for stale `.corrupt-*`.
6. Agent state folder: pass only the brain's memory/state (not `join.log`, not auth). The store refuses secrets but does not know which bot files are worth keeping.
7. #440 cache keys should include `campaign.id` + `epoch` + checkpoint `seq` so a resumed run is never mistaken for a fresh-seed run.

## Gaps (honest list)

* **Not wired and not tried on a real world.** All tests use a hand-built `level.dat` (gzipped NBT with `Data.LevelName`, `Data.WorldGenSettings.seed`, `Data.Version.Name`,
  `Time`, `DayTime`) and a few small files. The reader's layout assumptions for 1.21.6 (seed under `WorldGenSettings`, version under `Version.Name`) are unverified against a real
  save; a real server run is the first thing to do once the runner is wired. The synthetic fixture passes `identityCheck` by construction.
* **Quiescence is detected, not enforced.** `changed-during-save` compares file sizes and mtimes before and after the copy; a same-size write within the filesystem's mtime
  resolution would be missed. The caller must stop the server (or `save-off` + `save-all flush`).
* **Lock takeover race.** Two processes finding the same stale lock in the same instant can both believe they own it; the pre-commit `held()` check narrows but does not close it.
  Pid reuse by an unrelated live process holds a dead writer's lock until it is 4 hours old.
* **Budgets are not transactional across campaigns.** The total-bytes and free-disk checks run once at the start of a save; peak use during a save is existing + new; a second
  campaign saving at the same moment is not counted. Quarantined `.corrupt-*` folders count against the budget until `cleanup`.
* **Eviction before commit.** To make room the oldest unpinned checkpoints are removed before the new one is copied; if that save then fails, they stay gone (the newest good one never is).
* **Cost.** Whole-file sha256 on every save and verify, no incremental copy, no compression; a multi-GB world will take minutes. Tests on this Windows machine take 35-50 s for the file
  (many small `fsync` and directory renames); that is the cost of the safety, not a hang.
* **No migrations.** Only schema 1 exists; the rejection paths for newer/older formats are tested by editing files, not by a real second version.
* **A restore crash is simulated in-process** (throws at three points); only the save has a killed-process test.
* **`guard.worldUp` itself is not exercised here** (it runs PowerShell); tests inject it. The default is the bed's own guard with the bed dir, as used by `runner.js`.
* **Not covered:** concurrent saves from two OS processes on one campaign beyond the lock race test; case-insensitive filename collisions across platforms; very long Windows paths;
  Walter's real accounts (the store only refuses a configured list of names, default `OzoGo444`; add Smeo's live name via `liveAccounts` when known).

## Transferable lessons (for `docs/guides/hands-off-loop-guide.md`, not yet added there so as not to touch shared docs from this branch)

* A checkpoint is real only when one atomic step says so (a rename), and everything before that step must be safe to find half-done and delete.
* Verify identity from the artifact itself, not from the caller's say-so; keep the weaker mode, but write it into the record.
* A delete helper that checks "strictly inside this root" and "has a name only I give my leftovers" is cheap, and it is what makes a cleanup button safe to hand to an unattended loop.
* Never follow a link while copying or deleting (the project already lost 20 packages to a junction on 2026-11-11).
* Return refusals as data with a code; a loop can branch on `locked`, `suspended` or `disk-low`, and cannot branch on an exception message.
