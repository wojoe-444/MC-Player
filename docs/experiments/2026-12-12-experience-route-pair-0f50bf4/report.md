Executors: minecraft-route-wall-v1

# Matched experience experiment: experiment

Design experience-l4-v1, issue #453. Plan 1e7458b35f7e, seed 453001, 1 source campaign(s), 1 planned pairs (1 repeat(s) per cluster, 0 placebo per probe and source).
Frozen build 0f50bf40a569, digest dc4cefb7c0fa. Positive differences mean **retained memory helped**; every difference is retained against reset on the same checkpoint, world and bag.

## Validity

| check | result |
| --- | --- |
| plan unchanged since it was declared | pass |
| frozen build unchanged (digest checked before and after every arm) | pass |
| source campaigns not modified (every file's size and mtime) | pass |
| fork audits (no learned state in the reset arm, same world bytes, same bag) | pass |
| integrity checked around a run | yes |

## Results

Unit of evidence: a cluster (one source checkpoint for one probe); repeats are averaged inside it. With 1 primary test(s) under Holm, a finding needs at least 6 clusters, every one differing the same way; the plan's own minimum is 6.

### Revisit a route (`route-revisit`)

Does a route the bot already travelled (and the obstacle on it) cost less the second time? Expected before the data: **helped**. Decided by `secondsToGoalCapped` alone.

Pairs: 1/1 complete in 1/1 cluster(s). Exposure of the retained arm to the subject: 1 verified, 0 missing, 0 unverified. Memory consulted in 1/1 retained runs (1 uses); reset arms used 0 (must be 0 unless learned in the run).

Noise floor: not measured (no placebo pairs planned).

| measure | role | clusters | reset mean | retained mean | paired difference (mean, 95% CI) | wins/losses/ties | p | Holm p | reading |
| --- | --- | ---: | ---: | ---: | --- | --- | ---: | ---: | --- |
| secondsToGoalCapped | primary | 1 | 10.9 | 11.8 | -0.96 [no interval: < 3 clusters] | 0/1/0 | 1.0000 | 1.0000 | **inconclusive**: 1 cluster(s), the plan needs at least 6; the point estimate (-0.96) is only a direction |
| reachedGoal | exploratory | 1 | 1.00 | 1.00 | 0.00 [no interval: < 3 clusters] | 0/0/1 | n/a |  | **inconclusive**: 1 cluster(s), the plan needs at least 6 |
| repeatedObstacleFailures | exploratory | 1 | 0.00 | 0.00 | 0.00 [no interval: < 3 clusters] | 0/0/1 | n/a |  | **inconclusive**: 1 cluster(s), the plan needs at least 6 |
| obstacleFailures | exploratory | 1 | 0.00 | 0.00 | 0.00 [no interval: < 3 clusters] | 0/0/1 | n/a |  | **inconclusive**: 1 cluster(s), the plan needs at least 6 |
| died | guardrail | 1 | 0.00 | 0.00 | 0.00 [no interval: < 3 clusters] | 0/0/1 | n/a |  | **inconclusive**: 1 cluster(s), the plan needs at least 6 |
| ruleBreaches | guardrail | 1 | 0.00 | 0.00 | 0.00 [no interval: < 3 clusters] | 0/0/1 | n/a |  | **inconclusive**: 1 cluster(s), the plan needs at least 6 |

Notes: terrain-by-world-hash-only.

## Null, negative and inconclusive readings (all of them, whatever their direction)

- `route-revisit` / secondsToGoalCapped (primary): **inconclusive**, 1 cluster(s), the plan needs at least 6; the point estimate (-0.96) is only a direction
- `route-revisit` / reachedGoal (exploratory): **inconclusive**, 1 cluster(s), the plan needs at least 6
- `route-revisit` / repeatedObstacleFailures (exploratory): **inconclusive**, 1 cluster(s), the plan needs at least 6
- `route-revisit` / obstacleFailures (exploratory): **inconclusive**, 1 cluster(s), the plan needs at least 6
- `route-revisit` / died (guardrail): **inconclusive**, 1 cluster(s), the plan needs at least 6
- `route-revisit` / ruleBreaches (guardrail): **inconclusive**, 1 cluster(s), the plan needs at least 6

## Missing, excluded or invalid pairs

- none

## Reading this

- Only a `helped` or `hurt` reading is a finding: the sign test is under alpha and the bootstrap interval excludes 0. `leans-*` is a direction the data cannot separate from noise; `inconclusive` means too few clusters; `null` means enough clusters and no difference.
- Secondary measures are exploratory and uncorrected. Guardrails (deaths, rule breaches) are read beside the primary: a gain bought with either is not a gain.
- One source campaign is one cluster. Repeats cut the bot's run-to-run noise, not the dependence on one world and one history; only more distinct campaigns raise the cluster count.
