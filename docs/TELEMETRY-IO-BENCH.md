# Synchronous telemetry costs on synthetic data

Windows, Node 22.23.5, base c6bc869. Run `node tools/telemetry-io-bench.js`
serially with project dependencies available. For the baseline use the same
script with the base revision of brain/telemetry/index.js. These measurements
ran baseline first in separate Node processes. Each case has eight warmups
and 41 observations. Times below are median / p90 in milliseconds.

Routine analysis reuses a full 3,600-sample ring with 450 successful digs,
a fixed clock and an already published window and alerts. The manifest is
absent or unchanged and empty. Each high pass uses a new observer, 12 noPath
events, an empty manifest read for the first time, and a new timestamp.
Thirty preliminary incidents fill both retention queues. The mock bot returns
stone and air for a synthetic shaft. The real snapshot encoder runs, but
these totals are specific to this cheap reader. They cannot be compared
directly with the Mineflayer shaft timings in 6580122.

## Baseline breakdown

| Synchronous operation | Routine, missing manifest | Routine, present | New high, empty log | New high, 400 prior rows |
| --- | ---: | ---: | ---: | ---: |
| Manifest stat and any read | .065 / .076 | .052 / .068 | .414 / .437 | .430 / .490 |
| Append | - | - | .228 / .239 | .233 / .269 |
| Trim from stat through return of final file call | - | - | .058 / .068 | 2.351 / 2.504 |
| Window write | - | - | .337 / .368 | .402 / .453 |
| Window list and eviction | - | - | .264 / .292 | .288 / .327 |
| Snapshot mkdir, list and eviction | - | - | .440 / .477 | .485 / .540 |
| Snapshot write | - | - | .309 / .331 | .340 / .379 |
| Summary temporary write | .287 / .332 | .269 / .308 | .298 / .354 | .315 / .362 |
| Summary rename | .361 / .441 | .343 / .377 | .386 / .420 | .389 / .448 |
| Alerts write | - | - | .237 / .276 | .247 / .293 |
| All outer fs calls | .712 / .834 | .648 / .755 | 2.989 / 3.156 | 5.364 / 5.733 |
| Whole analysis | 1.145 / 1.884 | 1.029 / 1.232 | 5.346 / 5.847 | 7.891 / 8.618 |

The script wraps outer synchronous fs calls during analysis only. Setup,
log seeding, validation and cleanup are outside the timer. The trim span
includes intervening JavaScript. The fs total excludes it and includes any
encoding inside Node file calls. Whole analysis includes instrumentation,
detectors, serialization and cube traversal. Percentiles are independent.

## Decode only retained flag records

| Seed before one high flag | Base trim | Changed trim | Base whole pass | Changed whole pass |
| --- | ---: | ---: | ---: | ---: |
| Empty | .058 / .068 | .059 / .071 | 5.346 / 5.847 | 5.425 / 6.124 |
| 400 rows with 2,048-byte messages | 2.351 / 2.504 | 1.406 / 1.626 | 7.891 / 8.618 | 6.093 / 7.364 |
| 150 rows with 5,500-byte messages | 2.302 / 2.696 | 2.061 / 2.294 | 7.150 / 8.714 | 7.019 / 8.601 |

The 400-row trim saved about 0.95 ms at the median. Keeping almost every
row left little benefit. Other file calls fluctuated between runs, so the
whole-pass difference cannot all be credited to trimming. No saving is
expected below 768 KiB or on routine passes. Summary publication dominates
routine file time and stays synchronous to preserve immediate visibility
and shutdown behavior. Policy reads and scheduling are unchanged.

The code still reads the complete file after each qualifying append. It
locates the last 150 nonempty records in the buffer before decoding.
LF cannot split a UTF-8 character. The final split, empty-line filtering
and trailing newline preserve CR, malformed byte replacement and order.
The serial telemetry test compares output bytes with the original algorithm
for two flags in one pass, including exact threshold crossing. No live data
or gameplay timings were used.
