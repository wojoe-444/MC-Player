# E1 replay and checkpoint investigation

The reported second dry spell scored **5, 2, 2, 2, 2, 2** once and passed in isolation. No draw sequence, failing ledger or file trace accompanied that run. The cause remains unknown. Two separate experiments tested scheduling sensitivity and loss of retry history.

## Player randomness

The replay at `21570ef` seeded step costs but left the picker's random draws to the host. Setting the initial heading to zero still leaves random destinations when a walk crosses the leash. In the five-hour gift case on dev-01, constant draws of 0 and 0.25 gave different wood attempt times. The [regression](../../test/autopilot.retry.validation.test.js) checks that this control still moves the schedule, that the default replay gives identical complete results under both ambient values, and that every duration follows the original cost stream.

Run `node test/retry-heading-stress.run.js` for the [sensitivity sweep](../../test/retry-heading-stress.run.js). Use all six development seeds, returns at minutes 180, 300 and 440, a 30-minute return, seven-minute restarts and four more hours after disappearance. Force each player draw to k/8 for k = 0 through 7. Each value affects both angle and radius. These repeated values cover eight directions and only a fraction of possible paths. Keep the original hour of warm-up per dry spell, limit of two unproductive wood runs per rolling hour and ten-minute recovery bound from the actual gift.

All 144 runs reached their horizons across 11,808 restarts with no reported boundary leaks. Every second dry spell scored two. The first dry spell and gift recovery met their bounds throughout. The sweep did not reproduce the outlier.

## Checkpoint faults

In a disposable copy of `21570ef`, supply the same seeded player stream externally and inject one `EBUSY` from the first read of `autopilot-retry.json` at or after the indicated minute. Use the five-hour gift case above. Read the worst second dry hour from the ledger, in dev-01 through dev-06 order.

| Injection minute | Before | With bounded retry |
| --- | --- | --- |
| 420 | 6, 6, 5, 5, 6, 6 | 2, 2, 2, 2, 2, 2 |
| 480 | 5, 5, 6, 5, 5, 6 | 2, 2, 2, 2, 2, 2 |

Previously a busy read sent a valid file down the corruption path. Starting fresh allowed a burst of failures. A single injected missing-file read at minute 420 also gave six on dev-01. One failed checkpoint replacement at that time gave two, consistent with an earlier save still being usable. Neither injection establishes that the original filesystem failed.

The [runtime](../../brain/autopilot/retries.js) now retries selected I/O errors once. Persistent read errors leave the file untouched and the picker runs in memory. Persistent save failures leave changes pending. Neither guarantees continuity through a real outage. Replay rejects reported retry errors and missing checkpoint loads after initialization. It cannot detect every stale but valid file or simulate a process killed mid-write.

## Historical comparison

`node test/retry-comparison.js` still verifies the historical fingerprint `ec24d7190cabf99f`. The [frozen simulator](../../test/fixtures/retry-5386a8e/replay-sim.js) matches the Git blob from `5386a8e` and retains its ambient draws. The two revisions share a judge and can take different random paths. The historical control scored 5–7 in the worst hour and `de491f991fd1fd8e` scored two in every one of 12 cases. Archived evidence and thresholds are unchanged. These offline checks give no field failure rate.
