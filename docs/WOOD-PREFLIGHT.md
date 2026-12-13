# Wood replay preflight

Run this screen before reserving a replay slot. It implements the checkpoint check suggested by audit commit `4688128`. Supply an absolute path to the marked offline campaigns directory and one campaign name. There is no default root or campaign search.

```text
node tools/offline/wood-preflight.js --root ABSOLUTE_CAMPAIGNS_DIR --campaign NAME
```

The CLI prints JSON. Compare `now` and `plus15` before booking. A pair that expires between them risks arm-order bias. A possible pair at both times still needs live probe evidence from both arms. The clock is wall time in milliseconds, with the second reading exactly 900,000 ms later. Age measures the last aggregate update. Individual sample ages are unavailable.

| Verdict | What the saved evidence supports |
| --- | --- |
| insufficient record | From this exact saved position, the recorded forward walks cannot supply two qualifying ranges with the required margin in the search area. |
| unknown | The ranges could work, but the remembered logs do not establish an ordered pair. Invalid or unsafe input also returns unknown at the top level with exit code 2. |
| possible | At least one nearer and farther pair of distinct remembered log columns has matching forward costs with the required margin. The report gives one example. |

A successful inspection exits 0. The screen cannot establish which trunks still exist, visibility, availability, hazard clearance, the first four visible columns, supply, task budget, skill vetoes, movement before the choice or even whether a wood step will run. A result applies only to this frozen record.

## Evidence

The reader checks the store marker, solo Ozo development configuration, latest committed sequence, manifest digest and both member hashes. It reads the offline Ozo UUID's gzipped player data for UUID, dimension and floating-point position. The map path and header must match the campaign ID and epoch and Ozo's profile identity (`ozogo444`). No other checkpoint payload is opened. This is a partial integrity check. It cannot verify the world or predict which save a full restore will accept.

The real map model queries in-memory rows only. Forward starts must be within eight blocks. A possible endpoint can be up to eight blocks beyond the 40-block search radius or three-block height allowance. These loose bounds deliberately allow uncertainty. The report lists forward aggregates, successful samples, failures, ages and model-rounded seconds. Qualifying walks need at least two successes, no failures, positive minimum, maximum at most 1.5 times minimum, non-stale confidence and age in [0, 3600000] ms. Exact failure counts also catch rates rounded to 1 by the map.

Only remembered present overworld logs more than four and at most 40 blocks away, within three blocks vertically, are tested. Each matching height is a possible first visible block. Column counts deduplicate x,z. The forward view keeps the map's sample ranking and tie order. A separate ordinary query reports reverse masking per matched log. The farther maximum must be at most 12 seconds and at least five seconds below the nearer minimum. Endpoints alone never establish trunk locations.

Use an idle, trusted offline store. The reader refuses live paths, linked input components, hard-linked files, locks, interrupted operations and ambiguous checkpoint directories. It neither takes nor repairs locks. It rechecks metadata but cannot provide an atomic snapshot against concurrent replacement. Limits include 1,024 checkpoint entries, a 4 MiB manifest, 512 KiB compressed and 2 MiB expanded player data, a 12 MiB map, 400 walks, 20,000 cells and 512 candidate logs.

## Synthetic demo and serial tests

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:WOOD_SYNTH_DEMO = '1'
node --test --test-concurrency=1 test/offline.wood-preflight.test.js
```

The test creates a temporary synthetic checkpoint and prints the CLI report when the demo flag is set. Two 46-minute-old walks give a five-second margin now. An older reverse entry masks the nearer walk under ordinary lookup. Both forward records expire by the second reading. No game, campaign service or existing data is needed.
