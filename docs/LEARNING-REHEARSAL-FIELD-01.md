# Stage 1 timing rehearsal 1, 2026-12-12

**NO-GO.** The disk reserve check failed on pair 1's reset arm. Only one of eight resumes completed. No pair had two observations. This disposable run provides no learning evidence and does not authorize study initialization.

## Run conditions

The clean checkout matched main at `d442f72dc025db157e4caa279f5c98c74b81735c`. All six serial [rehearsal](LEARNING-REHEARSAL.md) tests passed. The dry run scheduled one inert origin and four alternating retained/reset pairs, each arm targeting 600 active ticks from the same save. The guarded localhost driver ran once on the default development bed with the normal lock and live checks. It exited 1. There was no retry or study initialization.

## Gates

| Session | Completion | Start drift (0–10 ticks) | Overshoot (0–20 ticks) | Guard scans and preflight | Observed Done to freeze | Live record and hash |
| --- | --- | --- | --- | --- | --- | --- |
| Origin | Passed, saved at 5 | N/A | N/A | Present | N/A | Record present, hash N/A |
| 1 retained | Passed, 603 ticks | Passed, 6 − 5 = 1 | Passed, 603 − 600 = 3 | Present | 35.0273 ms | Present |
| 1 reset | Failed, disk reserve | Missing | Missing | Present | 6.4299 ms | Missing |
| 2 reset, 2 retained | Both unrun | Missing | Missing | Missing | Missing | Missing |
| 3 retained, 3 reset | Both unrun | Missing | Missing | Missing | Missing | Missing |
| 4 reset, 4 retained | Both unrun | Missing | Missing | Missing | Missing | Missing |

The retained arm froze and saved at tick 609. Both attempted arms reference the origin world hash. The reset arm returned no clock or active tick count. For **each of pairs 1–4**, both `clocksMatch` and `liveMatch` returned false because evidence was missing. No observed pair demonstrated a mismatch. The complete-series and complete-evidence gates failed.

The driver required 6,000 MiB free. The failing reading was not recorded. A separate check after cleanup found 4,697 MiB free on the bed volume. Worker scans ranged up to 18.68 seconds. The recorded freeze intervals begin at launcher detection and exclude any delay before detection.

After exit, the bed lock was absent, no rehearsal directories remained and no Java, rehearsal driver or join processes were found. The checkout was still clean at the pinned revision.

## Sanitized driver result

All returned rows follow in execution order. Times are in milliseconds. Private control paths and logs are excluded.

```json
{
  "head": "d442f72dc025db157e4caa279f5c98c74b81735c",
  "setupScanMs": 862.2015,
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
        "preflightMs": 4023.9124999999985,
        "scansMs": [
          717.0832999999984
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
        "zero": 5,
        "day": 0,
        "daytime": 1503,
        "frozen": 5,
        "end": 5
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
      "worldHash": "0a19f6a5b4128c318344e662712f81011582cdd11dfdf5daa5ed89b587a33df2"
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
      "status": "completed",
      "issues": [],
      "liveHash": "e30ec13db9b30e69233a4b7a302a0c24b92d886384ccfc426938f4e5bc16f5cb",
      "timing": {
        "preflightMs": 564.0810999999958,
        "scansMs": [
          729.3050000000003,
          950.5430000000051,
          18680.814900000012,
          673.8015000000014,
          7616.090399999986,
          571.2302999999956,
          7606.9695000000065
        ],
        "doneObservedToFreezeMs": 35.02730000000156
      },
      "start": {
        "world": "0a19f6a5b4128c318344e662712f81011582cdd11dfdf5daa5ed89b587a33df2",
        "state": "0dda4b5b3ec205d5b05def340bbcaa70f1990a767e2223715297cbadda7f0a56",
        "memoryFiles": []
      },
      "clock": {
        "saved": 5,
        "zero": 6,
        "day": 0,
        "daytime": 1504,
        "frozen": 609,
        "end": 609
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
      "ticks": 603,
      "drift": 1,
      "overshoot": 3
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
      "status": "failed",
      "issues": [
        "disk reserve"
      ],
      "liveHash": null,
      "timing": {
        "preflightMs": 1464.532199999987,
        "scansMs": [
          541.2550000000047,
          1104.5397999999695,
          13179.136500000022,
          423.633300000045
        ],
        "doneObservedToFreezeMs": 6.429899999988265
      },
      "start": {
        "world": "0a19f6a5b4128c318344e662712f81011582cdd11dfdf5daa5ed89b587a33df2",
        "state": "4e6ccf4b51f68b3d68e39223ac574cc379794a1c532a3e94d5f51c09a688fde0",
        "memoryFiles": []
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
