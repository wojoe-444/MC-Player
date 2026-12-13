# Does stopping at 24 berries save travel after eating?

**Keep the baseline for repeated trips to a finite row.** In the spaced row,
stopping at 24 saves 48 blocks on the first round trip. Four later meals each
take the bag from 24 to 22, so the picker sends the bot out again. The four
round trips cost 12 + 24 + 36 + 48 = 120 blocks. The baseline takes one trip,
reaches 32 and eats down to 24. Both pick five bushes and finish with 24.
The extra 72 blocks come entirely from retracing the lane.

## Reproduce offline

From the a799441 checkout with both commits available locally, run in PowerShell

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 tools/offline/berry-cycles.js
```

The standalone test loads the two versions of `brain/autopilot/plan.js` with
`git show` and compiles them in memory. All other modules come from the checkout.
The plans also differ in torch crafting, which never runs with 48 torches.
A third copy changes only the first stop check in the berry loop.

## Whole trips

Cells give **walk calls / blocks** through the last return. Each visit includes
approach attempts, any final pickup walks and the return to work, omitting
zero-length moves. Visits count berry jobs, including ones within reach.
The last column applies to all three plans.

| Case | a799441 | 05453c2 | Finish reachable group | Visits in same order | End stock |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spaced row | 5 / 48 | 8 / 120 | 8 / 120 | 1, 5, 5 | 24 |
| Compact group | 3 / 30 | 10 / 130 | 6 / 60 | 1, 5, 2 | 24 |
| Split around work | 5 / 120 | 8 / 120 | 8 / 120 | 1, 5, 5 | 24 |
| Work 16 blocks farther away | 6 / 80 | 10 / 280 | 10 / 280 | 1, 5, 5 | 24 |
| One ripe bush | 2 / 22 | 2 / 22 | 2 / 22 | 1, 1, 1 | 16 |
| First and third drops missed | 5 / 48 | 7 / 96 | 7 / 96 | 1, 3, 3 | 20 |
| All drops missed | 5 / 48 | 5 / 48 | 5 / 48 | 1, 1, 1 | 14 |
| Stop two blocks short along lane | 6 / 50 | 12 / 152 | 12 / 152 | 1, 5, 5 | 24 |
| Delay collection until movement or pickup | 5 / 48 | 13 / 168 | 13 / 168 | 1, 5, 5 | 24 |
| Urgent meal first, starting at 24 | 5 / 48 | 8 / 120 | 8 / 120 | 1, 5, 5 | 24 |
| Regrow all before every meal | 5 / 48 | 0 / 0 | 0 / 0 | 1, 5, 5 | 24 |
| Both approaches blocked, no meals | 2 / 0 | 2 / 0 | 2 / 0 | 1, 1, 1 | 22 |

The isolated variant keeps picking within 4.2 blocks after reaching 24,
retaining both checks after movement. In the compact group it trades a
longer first visit (four walks, 30 blocks versus two walks, 22 blocks)
for three fewer visits. Its six total walks include two pickup walks.
It leaves the spaced-row regression intact. I would keep this variant
experimental. The strict stop helps when a nearby bush reliably regrows
before the next meal or when the horizon ends before another meal.

## What the simulation covers

- Production picker, step runner, inventory, eating skill and berry loop.
  Daytime, equipped bag, unrelated crop, storage and shelter jobs cooling.
  Start with 22 berries. After the initial iron selection and return, repeat
  four times with two minutes of synthetic work and hunger set to 14.
  Eating wins and consumes two berries to reach 18. The urgent case adds
  another such meal before the first harvest. The iron step is selected
  but its work is simulated at a fixed point.
- The runner gives successful activations a one-second cooldown even when
  drops are lost. Check the next pick immediately and at expiry. With both
  approaches blocked, iron remains eligible at 89,999 ms and berries become
  eligible again at 90,000 ms.
- Straight open lane at z=0, bushes alongside at z=1. Work at x=0 except
  the distant case at -16. Row x positions are 1, 7, 13, 19, 25. Compact
  positions are 12 through 16. Split positions are -20, -12, 1, 12, 20.
  Approach along the lane to one x block short unless specified. Picked
  bushes become unripe. No regrowth and full regrowth bracket availability.
- Each activation yields two berries unless explicitly missed. Model drops
  along the lane within one x block as collectible immediately or when
  passing. The delayed case disables immediate collection. Final pickup
  takes nearby drops within the requested radius with a ten-block walking
  budget. No pathfinding, random ticks, mining, elapsed-time or yield claims.
