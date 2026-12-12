# Experience memory: bounded, evidence-linked consolidation of episodes, facts, lessons and promises (issue #450)

Roadmap #439, release R2 "Experience". Code: `brain/memory/consolidate/` (`model.js` records and rules, `sources.js` the journal reader, `ledger.js` who owned the journal when, `store.js` the per-world per-player
file, `text.js` redaction and names, `index.js` attach and the pass). Hooks: `brain/memory/index.js` (starts it, `bot._memory.experience`, the dawn brief's `experience` section), `brain/autopilot/reflect.js`
(`patterns()` gains the shareable lines; `experience(q)` and `whyAbandoned(subject)`, which are shareable-only because planner text may leave the machine; the player's own `bot._memory.experience` sees everything it remembers). Tests: `test/experience.model.test.js`, `test/experience.integration.test.js` (fake clock, synthetic journal lines and temp folders,
real `tools/offline/lib/campaign.js` checkpoints on synthetic folders; no server, no Minecraft, no network, no live data).

**What it is.** What one player has *lived* in one world, kept small and checkable: what happened (deduplicated), what it believes now (with where it came from), what it learned from repeating a failure, and what it
has promised. Every record carries up to five pieces of evidence (id, time, source, kind, text) that can be checked against the journal. **What it is not.** The map of places and resources (that is
[WORLD-MEMORY.md](WORLD-MEMORY.md), which it reads only to name the place an event happened near), a planner, or a model call. Nothing here calls a model, the network or the world.

## Files and isolation

```
<bot state>/memory/consolidate/<world-slug>-<hash>/<player-slug>-<hash>.json     one memory: a world and a player (the records and the journal cursor)
<bot state>/memory/consolidate/sessions.json                                      who owned the journal when (hashes only)
```

The same three locks as the world map keep two worlds, or two players, apart (file name, header, one-world-one-player handle). A copied file whose header does not match is renamed `*.identity-mismatch-<t>` and the
memory starts empty; it is never merged. Events that name another `world`/`player` are refused and counted. A world id is never "unknown": with no identity the memory does not start.

**The journal belongs to a bot folder, not to a world**, and its events carry no world id. A folder can host several worlds over time (a disposable trial after a campaign, a resumed campaign after another). So each attach appends a
session `{at, w, p}` to `sessions.json` when the owner changed, and an event belongs to the owner of the latest session that began at or before it. A world reads only its own sessions; events older than the first session are
skipped because ownership cannot be established. Checkpoints copy the whole bot folder, so the ledger, the memories and the journal come back together.
A checkpoint restored into another agent's place gives that agent a file of its own (the other file stays untouched beside it) and the journal events of the other session are skipped as foreign.

## What goes in

Only these journal kinds are read (`sources.js`); everything else (chat, items, flags, free time, briefs) is skipped and counted, because it may hold what a person said.

| `k` | Fields | Becomes |
| --- | --- | --- |
| `step` | `pos` | context only: where the bot was, so a later `result` can be placed near a known place (valid 30 minutes) |
| `result` | `step`, `out`, `why`, `day` | `out` of `fail`/`error`/`timeout`/`aborted`/`parked`: an episode on `step:<id>` near the nearest named place within 48 blocks; `ok`: a success count for that step and place |
| `death` | `cause`, `pos`, `doing` | an episode and the fact `<place or 32-block area>#danger = deadly` (source `self`) |
| `alarm` | `ev: raised`, `type`, `step`, `cause` | an episode `stalled` |
| `abandon` | `subject`, `why`, `pos?` | an episode, and the fact `<subject>#status = abandoned` with the reason |
| `resume`, `visit` | `subject`, `why?` | the fact `<subject>#status = active` (the contradiction case below) |
| `fact` | `subject`, `attr`, `value`, `why`, `src` (`observed`, `told`, `inferred`), `vis` | a fact (told facts are private) |
| `promise`, `promise-kept`, `promise-broken`, `promise-released` | `text`, `to`, `due`, `vis`, `why` | a promise, or its closing |

Subjects are `route:<a>-><b>`, `site:<name>`, `place:<name>`, `step:<id>`, `area:overworld|<cx>|<cz>`, `resource:<name>`. A module records an event with `bot._journal.add('abandon', { subject, why })` (the journal
is the record; the pass reads it at dawn) or directly with `bot._memory.experience.ingest({ at, k, ... })` (use one path per event: the same real event on both counts twice). Redaction (`text.js`) removes
e-mail addresses, IPs, absolute paths and credentials-looking strings before anything is stored.

## What is stored (all tables capped, weakest dropped first)

| table | cap | what |
| --- | --- | --- |
| `episodes` | 250 | `subject`, `near`, `outcome`, `why`, `n`, first/last time, up to 10 in-game days, `ev`. One record per (kind, subject, near, outcome, reason): "lava at 10,64,3" and "lava at 11,64,3" are the same reason (numbers collapse) |
| `facts` | 200 | `subject#attr`, `value`, `why`, `src`, `cf`, `n`, `ev`, `hist` (the 6 claims it replaced, with the rule and the evidence that replaced them), `disputed` (a refused weaker claim) |
| `procedures` | 60 | a lesson "do not retry X near Y while Z holds": needs 3 separate, consistent failures (same reason); `active`, `revoked` (it worked afterwards) or reactivated (it failed again) |
| `promises` | 120 | `text`, `to`, `due`, `status` (`open`, `kept`, `broken`, `released`), `vis`, `why`, `ev`. **An open promise is never dropped**: at the cap, closed ones make room, and with none to drop the new one is refused and counted |
| `okStats` | 200 | successes per step and place (what revokes a lesson) |
| `contradictions` | 100 | every replacement and every refusal (`rejected: true`) |
| `seen` | 3000 | evidence ids already taken (re-reading a journal line is harmless) |

Confidence halves every half-life of the injected clock: facts 14 days, a status 30 days, episodes 30 days (longer when often repeated), lessons 30 days. Below 0.35 a record is `stale` (answers say "long ago, it may have changed"),
below 0.08 it expires and the next pass deletes it. Promises do not age.

## Contradictions (provenance, not overwrite)

Sources rank `self` 4 (its own act or body), `observed` 3 (a recorded outcome), `told` 2, `legacy` 1, `inferred` 0.
* Two first-hand records (rank 3 or 4): the newer wins, because it is the state of the world now. The old claim moves to `hist` with the rule (`newer-first-hand`) and the evidence that replaced it.
* Otherwise the stronger source wins; a weaker newer claim is **refused and logged** (`refused-weaker`, kept as `disputed`) unless the belief it contradicts has aged below the stale line (`stale-yielded`).
* News older than what is held never replaces it (`late-refused`, kept in the history).
* A lesson is revoked by a later success at the same step and place (`success-after-failure`) and reactivated by a new failure.

## Questions

| call | answers |
| --- | --- |
| `why('site:iron-east')` / `why('swamp')` | **Why was it abandoned?** Only from recorded `abandon` events. `known: true` with the reasons (count, first/last time, evidence) and any later `resume`; `known: false` when an abandonment was recorded with no reason ("the reason is unknown"); `verdict: 'unknown'` when there is no such record, and when there is only trouble (failures near it: shown as `related`, never turned into "abandoned"). A bare name matches a site, place or an end of a route |
| `recall({ q?, subject?, kind?, max?, includeStale?, shareable? })` | matching records, strongest first (at most 20), each with its `status` (`fresh`/`stale`), `evidence`, `history` and `disputed`. Nothing matching is `verdict: 'unknown'` ("the player has no memory of it", which says nothing about the world) |
| `promise.make / keep / break / release / list / get`, `promises({ status })` | breaking or releasing needs an honest reason; the same promise made again is not a second promise; `overdue` is computed, never silently closed |
| `forBrief({ max })` | the few lines anything *outside* the player may read: shareable lessons and abandoned places, shared promises, and only a **count** of private promises |
| `digest()`, `contradictions()`, `counts()` | sizes, refusals, the last pass |

## The pass (bounded, nightly)

`attach()` runs `pass()` on start, at each in-game dawn (day number changed; at most every 10 minutes of the injected clock; with no day known, every 20 minutes), while a backlog remains (one slice per tick), and at stop.
One pass reads at most 4000 journal lines or 4 MB (the cursor advances only past complete lines; the rest waits for the next pass), folds them in, derives lessons, ages beliefs and enforces the caps. It never throws and
never touches the bot's world. It runs under a **planner-off profile** exactly as under a planner: it is started by `brain/memory` independent of the brief, the planner and the autopilot.

## Privacy

* Per world, per player: nothing crosses (tests: two players, two worlds, copied files, renamed worlds, the ledger, a checkpoint of one agent restored for another).
* `vis: private` is the default for promises and told facts. A private record is **never** in `forBrief()`, in `recall({ shareable: true })`, in the dawn brief request that goes to the laptop job, or in the planner text `reflect.patterns()` builds; the
  player itself can still recall it. Shared promises (`vis: 'shared'`) are shown.
* Chat, free-time choices, briefs and flags are never read. Contact details, paths and credential-looking strings are redacted before storage.

## Switches and rollback

`BOT_EXPERIENCE=0`, an empty file `brain/state/experience-off`, or `api.experienceMemory === false` leave the bot playing without it (`bot._memory.experience === null`). Deleting `memory/consolidate/` resets every memory and the ledger.
Reverting the commit is safe: nothing else reads these files, and `reflect.js` and the brief fall back to their old text when no handle is registered. A file written by a newer format is opened read-only.

## Evidence (what the tests prove)

`NODE_PATH=<a node_modules with vec3> node --test test/experience.model.test.js test/experience.integration.test.js` (the model file needs no dependencies).

* dedupe: twelve failures with different coordinates are one episode with a count, bounded evidence (first and newest kept), and the same journal line twice is one piece of evidence;
* lessons: two failures are no lesson, three consistent ones are, a success revokes with provenance, a new failure reactivates, a different reason is a different lesson;
* contradictions: newer first-hand wins with the old claim in `hist`, a told claim against a fresh look is refused and logged, late news never replaces, an aged belief yields;
* `why`: reason and evidence; resumed after abandonment; no reason is "unknown reason"; failures alone and no record are `unknown`; old answers say so;
* promises: survive a restart, overdue ordering, honest break reason, caps never drop an open promise, 3000 days do not forget one;
* bounds: 400 events of mixed kinds against tiny caps leave every table within its cap, the file small, every record with evidence and the open promise intact;
* privacy: contact details, paths and credentials never in the file; private promise counted, never quoted, in the brief, `recall({ shareable })` and `reflect.patterns()`; chat and free-time events skipped; hostile subjects and ids cannot escape;
* isolation: two players, two worlds, slug collisions, copied files quarantined, foreign events refused, no identity no memory, newer-format read-only, torn file set aside;
* the ledger: one folder, worlds A, B, A again and another player: each reads only its own sessions, the pre-ledger history is ignored;
* wiring: planner-off profile (no planner, no brief, no autopilot) starts it, answers `why`, restarts with promises and cursor intact (nothing read twice), dawn trigger and its 10-minute guard, every switch;
* the dawn brief request and `reflect.patterns()` carry shareable experience only;
* **real checkpoints**: a campaign checkpoint restored later gives back exactly its own promises, lessons and cursor; what happened after the checkpoint is gone, not half-remembered; another agent's experience is not in it; a checkpoint restored into another agent's folder leaves that
  agent with a memory of its own; a new world in the same folder does not see (or delete) the old world's file.

## Limitations (honest)

* **Not proven in an isolated-bed run, or with a real server.** The evidence is fixtures. The first real check is a bed run reading `digest()`, `contradictions()` and a few `why()` answers afterwards.
* **Few producers today.** The running bot already writes `result`, `death` and `alarm` events; nothing yet writes `abandon`, `resume`, `visit`, `fact` or `promise`. Until a skill, goal or chat path emits them (out of scope here: skills and goals are untouched), `why()` answers "unknown" for real
  runs, which is the honest answer, and lessons come from repeated step failures only.
* **Not wired into any decision.** No step reads `recall()` or the lessons; they appear in the dawn brief's state and in `reflect.patterns()` text. Acting on a lesson ("stop repeating failed actions until conditions change") is #445.
* **Placement is approximate.** A `result` has no position; it uses the position of the last `step` event within 30 minutes and the nearest named place of the world map within 48 blocks (overworld only; journal events carry no dimension).
* **The ledger assumes one world at a time per bot folder** and one clock. Entries older than the earliest retained session are ignored.
* **"Same reason" is lexical**: numbers collapse and words are lower-cased; "no pickaxe" and "ran out of picks" are two reasons. Recall is token overlap, with no semantics.
* **Half-lives, the 3-failure rule and the caps are first guesses**, not tuned. The journal keeps 30 days; the consolidated records outlive it (decaying), so a very old answer rests on the record alone.
* Promises are never inferred from chat; they are made explicitly or by a `promise` event. Breaking one is a decision for the player, not a timeout.
* Not measured: whether recall changes any outcome. That is #453 (retained versus reset memory).

## Promise `need` and re-made promises (issue #463)
`promise.make` takes an optional `need: { item, n }`: the units that promise commits. Whoever offers that item (brain/negotiate) subtracts the open promises' `need` from what it may give away, so a player's earlier commitments are never traded away. A malformed `need` is dropped, not guessed.
A promise that was closed and is made again (same person, same words apart from numbers) now takes the **new text** and need when it reopens; before, it kept the old numbers.
