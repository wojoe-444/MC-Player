# Passive observation and coal feedback at aa33183 (#614)

A visible, unchanged coal cell can lose its feedback opportunity before Smeo replies. In this fixture the recheck of known cells alone was sufficient. With 160 rays the second sample accepted coal twice, and with zero rays it accepted coal once. Both advanced the local timestamp and count. Ozo reopened that refreshed memory after Smeo reported a correction and kept coal through the next idle tick in both runs.

The publication snapshot requires an exact time and count match. This conservative rule is documented in [BOARD-FEEDBACK.md](BOARD-FEEDBACK.md). It cannot distinguish a routine confirmation of the old terrain before the reply from newer evidence. The tests print the two outcomes as diagnostics so a future change can admit a valid direct sight. A passing run alone does not establish that feedback was reachable.

## Observations

All rows start with Ozo publishing visible coal. The fixture then replaces it with copper and Smeo sees copper through the ordinary teaching routine. The public reply only says corrected. Counts below exclude publication and Smeo's own task.

| Ordering | Ozo feedback starts | Private receipts | Accepted teaching sight | Passive sight of interest | Final memory |
| --- | ---: | ---: | --- | --- | --- |
| Restart, idle first | 1 | 1 | copper | none | copper |
| Coal sampled again before reply, either ray setting, restart, idle | 0 | 0 | none | coal | coal |
| Publisher samples copper before next idle | 0 | 0 | none | copper | copper |
| Restart, first sample at +500 ms, idle | 0 | 0 | none | copper | copper |
| Sample injected at scheduler start | 1 | 0 | none | copper | copper |
| Wall through first sample and idle | 1 | 1 | none | none | coal |
| Same spent opportunity, remove wall, idle again, then sample | 1 cumulative | 1 cumulative | none | copper | copper |
| Wall clears between first sample and idle | 1 | 1 | copper | none | copper |
| Share 10970, reply 10990, idle 11010 and 24000 | 0 | 0 | none | none | coal |

A start records scheduler dispatch. A receipt records the one-shot claim before sight. The fixture traces accepted target calls through the real memory method, separating calls inside observer.sample() from teaching. A block read alone proves neither. In the late case the window has closed at the first idle tick. At dawn the 6000-tick lead has expired and only the reply remains open.

## Reproduction and limits

From the repository root in PowerShell run

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/board.feedback-passive.test.js
```

Nine serial tests use temporary private stores, a shared temporary board, the voxel helper's ray caster, real memory, observer, scheduler and teaching. Restart disposes memory and attaches a fresh bot and scheduler to persisted state in the same Node process. It does not exercise process startup or a new process hello. Smeo's navigation is simulated. Autopilot willingness, health, light and inventory are controlled.

The fixture stops observer timers and calls sample explicitly, with a synthetic 50 ms per tick and the wall-clock ray budget disabled. The zero-ray control changes only the post-publication observer. Long gaps skip intervening samples. The start hook forces a specific interleaving. These cases establish possible orderings and attribution, without measuring natural timing, frequency or live behavior.
