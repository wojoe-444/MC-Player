# North-narrow proximity development attempt

**Incomplete.** One attempt on clean main `9d3137a` ended at the training timing audit. The runner recorded **wall clock drift** as an integrity or observation failure. Count one invalid attempt, zero audited probes and no observed contamination. There was no retry. The dry run and all nine serial synthetic tests passed before launch.

## Training observations

The single plain dispatch timed out without arriving at B. The cell matcher recorded zero prior hits and hit one, with no retained use. All 12 guided survey goals succeeded. The server samples confirmed B on the outbound trip and A on return, with passage around the west corner both ways. The walker reported six verified segments. These observations describe training only. The audit stopped before checkpoint creation.

| Training action | Walker result | Terminal server observation | Elapsed from launch (s) |
| --- | --- | --- | ---: |
| Plain encounter | Timeout | Outside B | 45.278 |
| Guided outbound | Success | At B | 120.717 |
| Guided return | Success | At A | 193.932 |

Training took 193.989 s through the save flush. The trace and timing log contained 392 samples with zero reported drops. The first interval was 1.404 ms. At sample 33 the wall stamp differed from elapsed time by 2,022 ms, exceeding the 100 ms limit. A read-only review found 12 samples over that limit, peaking at 3,682 ms at sample 213.

Three elapsed intervals independently exceeded the 3 s limit. The timing report attributed most of each interval to time after the preceding sample and before sleep. It does not establish the cause.

| Samples | Gap (ms) | Before sleep (ms) | RCON round trip (ms, rounded) |
| --- | ---: | ---: | ---: |
| 67–68 | 3,291 | 2,828 | 1 |
| 95–96 | 3,514 | 3,059 | 1 |
| 213–214 | 4,136 | 3,684 | 1 |

## Missing probe evidence

| Probe in fixed order | Status | Retained dispatch, arrival, time and matcher pair |
| --- | --- | --- |
| off | Unstarted | Unobserved |
| on | Unstarted | Unobserved |
| contrast-reset | Unstarted | Unobserved |
| placebo-a | Unstarted | Unobserved |
| placebo-b | Unstarted | Unobserved |

The incomplete record lists no completed arms. No probe receipts or completion record exist. No arm counts as a miss or a no-opportunity observation. Matcher disagreements, prior counts, splits, merges, cooling, walker versus server disagreement, reset integrity and placebo agreement are unknown. There is no arrival contrast or on-minus-off estimate for score, terminal time or sampled distance.

The training server passed the save and clean shutdown checks. Both loopback ports had no listeners afterward, the dependency link was removed and the bed lock was released. Raw logs, timing diagnostics and the disposable workspace remain private.

## Independent timing check

All 392 elapsed timestamps matched between the trace and timing files. For each of the 12 wall discrepancies over 100 ms, the next row's pre-sleep duration matched the discrepancy within 2 ms. The three largest delays account for all three gaps above 3 seconds.

In the frozen runner, the elapsed timestamp is taken before the synchronous trace append. The wall timestamp is taken after that append, before sleep. These readings bracket the write and any process suspension during the same interval. The mismatch alone cannot establish a system clock change or identify a disk fault. Sampling both clocks together would still leave the three real coverage gaps. This attempt remains invalid.
