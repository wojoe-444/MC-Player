# North-narrow buffered recording field report

**Incomplete. One invalid attempt, zero audited probes.** The off probe
exceeded the three-second observation limit during its final approach.
The runner stopped at the timing audit with `sample order or gap`.
The recorded failure was observation loss. There was no observed
contamination, interruption, trace overflow, append error or drain timeout.
No arm earns a score, verified arrival, retained-use credit or miss.

## Run and coverage

The [buffered protocol](NORTH-NARROW-BUFFERED-PROTOCOL.md) and
[original protocol](NORTH-NARROW-PROXIMITY.md) ran once on clean detached
`723e360077a27b138c5119600784cde604e1d8cb` with Node 22.23.5, Java 21
and the prepared 1.21.6 server. The dry run and all 30 serial synthetic
tests passed, including survey ordering under delayed writes, gap and
clock-jump rejection, and bounded drain after successful and failed play.
The guarded runner launched on 2026-12-12 at 23:45:20.465 EST and exited
with code 1 at 23:51:16.670 EST, within the 2,400 s budget. It used a
fresh north-narrow world and seed 453011 for both world and bot.

| Session | Samples | Drops | First gap (ms) | Maximum gap (ms) | Maximum absolute drift (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Training | 424 | 0 | 1.805 | 974.052 | 1.717 |
| Off | 261 | 0 | 5.867 | 3,602.712 | 0.761 |

Both sets of sample indices and elapsed stamps matched the traces.
Drift stayed within 100 ms. The sole excessive interval was off samples
259–260. The read-only timing report showed about 453 ms asleep, 1 ms
in RCON and 3,149 ms after the response. It also found a walker stall
and no overlapping server lag warning. These observations establish
neither the cause of this gap nor the cause of earlier gaps.

## Training and partial observations

Training qualified. The plain walk timed out at 45.653 s with zero
prior hits, hit one and no memory use. All 12 guided goals succeeded.
The server confirmed B outbound and A on return, with west-corner
passage both ways. The walker finished those actions at 118.427 s and
191.790 s. Training took 192.307 s including flush. The stopped save
yielded a checkpoint with six verified segments and one obstacle.

**Off, unaudited.** The plain dispatch settled as stuck at 39.889 s.
A read-only reconstruction from the pre-hit snapshot matched the
recorded in-cell split. Cell had one prior hit and proximity had zero.
Neither was cooling. Cell selected the prior and recorded hit two.
This was a cell-only prior, with no merge, agreement, proximity-only
prior or double miss. The alternate lookup says nothing about how an
on walk would have proceeded.

The private trace showed 45 ordered vertex dispatches matching installed
leg fingerprints, IDs, geometry, waypoint indices, memory events and
successful settlements. It also showed west-corner passage, six traversal
events, zero replans and a successful separate final step. The writer
reported one episode with no drops or errors. The walker reported
verified-route success and the terminal server sample was within goal
tolerance at 123.329 s. Sampled horizontal distance was 557.101 blocks
across the available observations, including the gap. These are partial
records only. The audit stopped before issuing an off receipt.

| Arm | Disposition |
| --- | --- |
| Off | Invalid coverage, unscored |
| On | Unstarted |
| Contrast-reset | Unstarted, reset behavior unknown |
| Placebo-a | Unstarted |
| Placebo-b | Unstarted |

The incomplete record contains zero completed probes and zero provisional
counts throughout. No completion file exists. The arrival contrast,
on-minus-off score, terminal time and distance differences, and placebo
agreement are unavailable. No conclusion about proximity benefit follows.

## Cleanup

Both serial server configurations used loopback. Both logs confirmed
all dimensions saved and RCON stopped. No owned runner, walker, server,
listening game or RCON port, dependency junction or bed lock remained.
The prechecks and raw evidence remain private. There was no retry.
