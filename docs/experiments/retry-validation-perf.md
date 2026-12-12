# Offline replay and retry validation performance optimization

Machine: Windows, Node `v22.23.5`, 16 logical CPUs (`AMD Ryzen 7 7700X`, 8 cores). Base commit: `a088a4b`. Scope: offline decision replay and retry validation tooling only; no changes to `brain/`, iron search, gameplay code, scoring, thresholds, seeds, test cases, or `test/fixtures/retry-5386a8e/`.

## Review verification

The initial measurements below used 9e1ab8f. Review restored JSON serialization for arbitrary records and canary scans, preserving own __proto__ keys and normalizing negative zero. Common fixed-shape observations still use direct copies. The revised simulator fingerprint is 8a9f1bf3899fed42.

On the revised code, 162 focused tests passed and the full 1,008-row matrix ran in 43.00 seconds with six workers and zero reported leaks. A separate same-machine comparison of node test/retry-validation.run.js --only C4 produced byte-identical JSON for all 12 rows in 11.044 seconds on a088a4b and 0.465 seconds on the revised code. These are single timings. They measure offline tests only.

## Measured bottlenecks (baseline CPU + fs profile)

Profiling five representative 9.5–12 h plays (`repaired/new-kinds` rs0/rs45, `repaired/house` rs0, `repaired/bag5h` rs7, `K1_parent/new-kinds` rs45; 1,408–1,651 ms/play) showed:

1. **Synchronous temp-dir filesystem I/O (~46–49% of wall time).** Because idle ticks advance the fake clock by 4 s while `missions.js` / `retries.js` mode caches expire at 2 s and `goals.js` role checks expire at 10 s, a single 12 h replay executed ~26,000 `fs.existsSync`, ~3,100 `fs.readFileSync` (mostly ENOENT on missing `role.json`), and ~600 `writeFileSync`/`renameSync` calls against an ephemeral temp directory on NTFS.
2. **JSON round-trip cloning across the evaluator/player membrane (~20.4% of total CPU samples).** `replay-sim.js` called `JSON.parse(JSON.stringify(v))` inside `clone()` and `cross()` on ~750,000 crossings per 12 h replay, mostly primitives and ~675,000 `{ name }` objects returned from `bot.blockAt()` during 3×5×5 terrain samples.
3. **Repeated path normalization and proxy coordinate parsing (~9% of post-I/O time).** `api.statePath(f)` called `path.join(dir, f)` ~26,000 times per play for the same few filenames, and the `cells` Proxy in `test/retry-validation.lib.js` / `test/retry-follow-up.run.js` allocated via `key.split(',').map(Number)` on every lookup while logs were in view.
4. **Serial execution of independent seeded runs.** `test/autopilot.retry.validation.test.js` (~125 plays) and `test/retry-validation.run.js` (1,008 plays) ran every independent `(case, policy, seed)` simulation on a single thread.

## Changes

* [`tools/offline/lib/replay-sim.js`](../../tools/offline/lib/replay-sim.js):
  * **Ephemeral in-memory state directory** scoped strictly to the per-play virtual `dir` prefix for `existsSync`, `readFileSync`, `writeFileSync`, `renameSync`, and `unlinkSync`, restored in `finally`. If any caller monkey-patches `fs` (such as checkpoint fault-injection tests), `play()` automatically falls back to a real OS temp directory on disk.
  * **Default hillclimber `api.profile`** (`{ get: () => ({ role: 'hillclimber' }) }`), matching the behavior of an empty state directory without `role.json` ENOENT churn.
  * **Direct boundary copies** for `bot.blockAt`, `bot.entity`, and `S.items`, keeping exact `boundary.crossings` counts, zero shared references between evaluator and player, and identical canary leak scanning.
  * **Cached `api.statePath(f)`** and hoisted `nearby` bounds in `bot.blockAt`.
* [`test/retry-validation.lib.js`](../../test/retry-validation.lib.js), [`test/retry-validation.run.js`](../../test/retry-validation.run.js), [`test/autopilot.retry.validation.test.js`](../../test/autopilot.retry.validation.test.js), [`test/retry-follow-up.run.js`](../../test/retry-follow-up.run.js):
  * Zero-allocation `x,y,z` parsing in the `cells` Proxy.
  * **Bounded reusable `worker_threads` pool** (`createPool`, default `Math.min(6, MAX_JOBS)`, hard cap `MAX_JOBS = min(8, availableParallelism())`, override via `--jobs N` or `RETRY_VALIDATION_JOBS=1`). Each worker has an isolated V8 heap, clock, `Math.random`, `process.env`, and `require.cache`, executes one replay at a time, and returns results in exact input order. No verdicts are cached.
* [`test/offline.replay.perf.test.js`](../../test/offline.replay.perf.test.js): regressions verifying bit-for-bit memfs vs real-disk equivalence, `fs` restoration and zero leftover temp dirs, `clone()` / membrane / canary behavior, and serial-vs-parallel pool determinism and job caps.

## Benchmarks (same machine, `NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules`)

| Workflow | Baseline | Single-thread (`jobs=1`) | Bounded pool (`jobs=6`) |
| --- | ---: | ---: | ---: |
| `node --test test/autopilot.retry.validation.test.js` (13 tests, 6 dev seeds) | 179,526 ms | 28,188–34,244 ms (cold/warm 34.2 / 34.0 s) | **9,441–11,462 ms** (cold/warm 9.44 / 9.45 s; final 11.17 / 11.46 s) |
| `node test/retry-validation.run.js --only C2` (108 runs) | 155,203 ms | 20,139–21,204 ms | **4,776–6,034 ms** |
| `node test/retry-validation.run.js` (full 1,008-run matrix) | ~20–24 min (doc / extrapolated) | — | **48,141 ms** (1,008/1,008 reached, 0 leaks) |
| `node --test test/offline.replay.test.js` (31 tests; incl. 12.3 s lock test) | 49,774 ms | **18,262–19,508 ms** (replay portion ~37.4 s → ~6–7 s) | — |
| `node --test test/offline.blindspots.test.js` (17 tests; incl. ~23 s frozen 5386a8e demo) | 38,091 ms | **24,600–26,538 ms** (current-code tests 15.1 s → 1.7–1.8 s) | — |
| `node test/retry-comparison.js` (incl. ~11.5 s frozen 5386a8e control) | 22,832 ms | **12,900–14,327 ms** (repaired arm ~11.5 s → ~1.5 s) | — |
| `node test/retry-follow-up.run.js --quick` (76 runs) | ~90 s (doc) | **12,873 ms** | — |

Worker scaling on `retry-validation.run.js --only C4,E2` (60 runs, bit-for-bit identical at every setting): `jobs=1` 8,942 ms, `jobs=2` 4,484 ms, `jobs=4` 2,662 ms, `jobs=6` 2,353 ms, `jobs=8` 2,242 ms. On `--only C2` (108 runs): `jobs=1` 20,185 ms, `jobs=4` 5,827 ms, `jobs=6` 4,776 ms, `jobs=8` 4,727 ms.

## Correctness and limits

* **Bit-for-bit replay equivalence:** 48 full `Sim.play` return hashes (entire ledger, `boundary.crossings`, `leaks`, `notes`, `final`, `selfReport`) across `repaired`, `K1`, `K2`, `K4`, `K5`, `D1`, `D2` and 3 seeds plus all 60 `C4`+`E2` matrix rows matched the unmodified baseline bit-for-bit across `jobs=1, 2, 4, 6, 8`.
* **Pinned historical fingerprint preserved:** `node test/retry-comparison.js` verified `original.code === 'ec24d7190cabf99f'` (unchanged frozen fixtures). The initial optimization fingerprint changed to `f1a0f8e0c2f63ac1` because `tools/offline/lib/replay-sim.js` is in `CODE_FILES`.
* **Limits:**
  * Historical controls that run the frozen `test/fixtures/retry-5386a8e/replay-sim.js` (`offline.blindspots.test.js` test 7 and the historical arm of `retry-comparison.js`) are intentionally unoptimized and retain their baseline ~23 s / ~11.5 s runtimes.
  * Remaining single-thread replay time (~183–408 ms/play) is dominated by unmodified production code (`retries.js` 75-block terrain scan per 4 s idle tick and `goals.js` module cache invalidation on restarts, ~16% in 7-minute restart runs).
  * Runs that monkey-patch `fs` for fault injection intentionally fall back to disk I/O so injected errors behave identically.
