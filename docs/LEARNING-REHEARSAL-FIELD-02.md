# Stage 1 timing rehearsal 2, 2026-12-12

**NO-GO.** The origin completed, but the first retained arm failed with `data get entity OzoOffline Health`. Zero of eight resumes completed. The driver exited 1 and left seven arms unrun. The error identifies the query, but the result does not establish why it failed. This was the second and final [rehearsal](LEARNING-REHEARSAL.md). Redesign is required before study initialization. Neither rehearsal provides learning evidence.

## Run conditions and cleanup

The clean checkout matched main at `3cf449097b794227c7faaf8f4a47d04c716f7eb5`. All six serial tests passed. The dry run listed one inert origin followed by four alternating retained/reset pairs targeting 600 active ticks per arm. The default offline bed was idle. The loopback driver ran once under the normal bed lock and guards. There was no retry or study initialization.

| Default bed volume, measured with `guard.freeDiskMb` | Free MiB | Required MiB | Result |
| --- | ---: | ---: | --- |
| Before play | 83,645 | 6,000 | Pass |
| After exit and cleanup | 81,044 | 6,000 | Pass |

No disk refusal was reported. After exit, the lock was absent, no rehearsal directories remained, and the process check found no Java, rehearsal driver or join processes. The live-world guard reported idle. The checkout remained clean at the pinned revision.

## Gates

| Session | Completion and saved end | Start drift (0–10 ticks) | Overshoot (0–20 ticks) | Preflight and scans | Observed Done to freeze | Live record and hash |
| --- | --- | --- | --- | --- | --- | --- |
| Origin | Passed, saved at 10 | N/A | N/A | Present | N/A | Record present, hash N/A |
| 1 retained | Failed, end missing | Missing | Missing | Present | 18.3536 ms | Missing |
| 1 reset | Unrun | Missing | Missing | Missing | Missing | Missing |
| 2 reset, 2 retained | Both unrun | Missing | Missing | Missing | Missing | Missing |
| 3 retained, 3 reset | Both unrun | Missing | Missing | Missing | Missing | Missing |
| 4 reset, 4 retained | Both unrun | Missing | Missing | Missing | Missing | Missing |

The retained arm started from the recorded origin world hash. Its missing clock and active tick count prevent checking the saved start, drift, frozen endpoint, overshoot and saved end. The freeze interval starts at launcher detection of Done and excludes earlier delay. The longest worker scan took 27,010.155 ms.

Both the complete-series and complete-evidence gates failed. For each of pairs 1–4, `clocksMatch` and `liveMatch` returned false because the observations were missing. No pair could be compared.

## Sanitized driver result

All nine rows and four pair results are included. Times are in milliseconds. The private STOP path and logs are excluded.

```json
{
  "head": "3cf449097b794227c7faaf8f4a47d04c716f7eb5",
  "setupScanMs": 3357.5186000000003,
  "verdict": "NO-GO",
  "rows": [
    {
      "job": {
        "id": "origin",
        "kind": "origin",
        "day": 0,
        "ticks": 0,
        "seed": 470000,
        "limitSeconds": 180
      },
      "status": "completed",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": 956.9004999999961,
        "scansMs": [
          10695.365299999998,
          883.4526000000042,
          1165.9306999999972
        ],
        "doneObservedToFreezeMs": null
      },
      "start": {
        "world": null,
        "state": "4e6ccf4b51f68b3d68e39223ac574cc379794a1c532a3e94d5f51c09a688fde0",
        "memoryFiles": []
      },
      "clock": {
        "saved": null,
        "zero": 10,
        "day": 0,
        "daytime": 1503,
        "frozen": 10,
        "end": 10
      },
      "live": {
        "pos": [
          0.5,
          64,
          0.5
        ],
        "hp": 20,
        "food": 20,
        "inventory": {
          "iron_pickaxe": 1,
          "iron_axe": 1,
          "iron_shovel": 1,
          "iron_sword": 1,
          "shield": 1,
          "torch": 64,
          "bread": 32,
          "oak_log": 32,
          "oak_planks": 64,
          "cobblestone": 64,
          "iron_ingot": 10,
          "coal": 16
        }
      },
      "ticks": 0,
      "worldHash": "1736d1c9d568f7988a2709ce8932232de1fa0c51cd1590ba2561f7793c5e9410"
    },
    {
      "job": {
        "id": "1-retained",
        "kind": "rehearsal",
        "pair": 1,
        "arm": "retained",
        "from": "origin",
        "seed": 471001,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "failed",
      "issues": [
        "data get entity OzoOffline Health"
      ],
      "liveHash": null,
      "timing": {
        "preflightMs": 758.9144999999844,
        "scansMs": [
          694.1247000000149,
          1063.015699999989,
          27010.155,
          15891.097299999994
        ],
        "doneObservedToFreezeMs": 18.35360000000219
      },
      "start": {
        "world": "1736d1c9d568f7988a2709ce8932232de1fa0c51cd1590ba2561f7793c5e9410",
        "state": "0dda4b5b3ec205d5b05def340bbcaa70f1990a767e2223715297cbadda7f0a56",
        "memoryFiles": []
      }
    },
    {
      "job": {
        "id": "1-reset",
        "kind": "rehearsal",
        "pair": 1,
        "arm": "reset",
        "from": "origin",
        "seed": 471001,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "2-reset",
        "kind": "rehearsal",
        "pair": 2,
        "arm": "reset",
        "from": "origin",
        "seed": 471002,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "2-retained",
        "kind": "rehearsal",
        "pair": 2,
        "arm": "retained",
        "from": "origin",
        "seed": 471002,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "3-retained",
        "kind": "rehearsal",
        "pair": 3,
        "arm": "retained",
        "from": "origin",
        "seed": 471003,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "3-reset",
        "kind": "rehearsal",
        "pair": 3,
        "arm": "reset",
        "from": "origin",
        "seed": 471003,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "4-reset",
        "kind": "rehearsal",
        "pair": 4,
        "arm": "reset",
        "from": "origin",
        "seed": 471004,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    },
    {
      "job": {
        "id": "4-retained",
        "kind": "rehearsal",
        "pair": 4,
        "arm": "retained",
        "from": "origin",
        "seed": 471004,
        "ticks": 600,
        "limitSeconds": 180
      },
      "status": "missing",
      "issues": [],
      "liveHash": null,
      "timing": {
        "preflightMs": null,
        "scansMs": [],
        "doneObservedToFreezeMs": null
      }
    }
  ],
  "pairs": [
    {
      "pair": 1,
      "clocksMatch": false,
      "liveMatch": false
    },
    {
      "pair": 2,
      "clocksMatch": false,
      "liveMatch": false
    },
    {
      "pair": 3,
      "clocksMatch": false,
      "liveMatch": false
    },
    {
      "pair": 4,
      "clocksMatch": false,
      "liveMatch": false
    }
  ]
}
```
