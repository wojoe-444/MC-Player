# Offline barrier falsification

## Preregistration at ec9ca04

Freeze before execution. Synthetic pairs only. No historical coordinates, radius search, world files or navigation runs. Each pair gets a fresh in-memory production network, one note at A, then obstaclePair at B. Positive prior hits mean merge. Score recurrence of the same directed, still-blocking surface toward the same destination. A newly usable nearby passage invalidates the old failure even if stone remains.

Use independent makeSim scenes and brain/los eyes and visibility. Cast 25 horizontal rays toward the goal bearing at 5 degree intervals from -60 to +60 degrees, six blocks maximum. Retain only visible first-hit solid block positions and material. Take the horizontal face-connected component containing the central hit. Missing central hit or fewer than two component blocks at either stop means abstain. Otherwise require identical goals and feet floors, at least two shared positions with equal material and both eyes strictly on the same side of the line through two adjacent shared blocks. Merge if satisfied, split otherwise. No map, labels, hidden blocks, inferred free space or cross-stop ray targeting as inputs.

Coordinates below are block indices, centered in X/Z. Feet Y64, floor Y63, stone wall X6 at Y64..66 spanning Z -8..24, goal (30,64,6) unless specified. Stops given as (X,Z).

|Pair|A to B and variation|Truth|
|---|---|---|
|near|(3,4) to (3,6)|same|
|wide|(3,2) to (3,8)|same|
|boundary|(3,11) to (3,12)|same|
|boundary-wide|(3,9) to (3,14)|same|
|adjacent|(3,4) to (3,8), omit Z6 throughout|different|
|replacement|(3,6) twice, B wall moves to X7|different|
|opening|(3,6) twice, B omits Z7|different|
|direct gap|(3,6) twice, B omits Z6|different|
|floors|(3,6) twice, stacked identical walls and floors four higher, B feet Y68, same explicit goal|different|
|reverse|(4,6) to (8,6), B goal (-18,64,6)|different|
|thin|(3,6) twice, only Z6 pillar|unknown|
|distant|(-2,6) twice|unknown|

Unknown means insufficient local support for identity, regardless of fixture continuity. Count splits on same, false merges on different, and abstentions separately by truth for every method. Report commitments on unknown separately. No credit for abstaining. Advance only to further offline study if candidate merges at least 3/4 positives including wide and a boundary, beats both baselines in correct positive count, makes zero false merges, explicitly splits at least 5/6 negatives including adjacent and opening, and abstains on both unknowns. Any failure stops this candidate. No retuning on these pairs.

## Results

**Stop this candidate.** The opening control falsifies the assumption that shared visible stone establishes a recurring blockage. Five matching blocks remained on one side of a new full-height passage one block off the centerline. The straight ray still hit the wall. In contrast, the direct gap removed the center hit and produced an abstention. Neither outcome explicitly rejected reuse.

The protocol was committed as afa1844 before execution. A/B/shared count unique blocks in the two center components and their material-matched intersection. On same pairs a split is an error. On different pairs a merge is an error. Unknown calls have no correctness label.

|Pair|A/B/shared|Cell|Proximity|Visible overlap|
|---|---|---|---|---|
|near|10/9/8|match|match|match|
|wide|9/10/5|match|split|match|
|boundary|8/9/8|split|match|match|
|boundary-wide|9/8/4|split|split|match|
|adjacent|6/6/0|false merge|false merge|reject|
|replacement|9/9/0|false merge|false merge|reject|
|opening|9/5/5|false merge|false merge|false merge|
|direct gap|9/0/0|false merge|false merge|abstain|
|floors|9/9/0|false merge|reject|reject|
|reverse|7/7/7|reject|reject|reject|
|thin|1/1/1|merge|merge|abstain|
|distant|0/0/0|merge|merge|abstain|

|Method|Matches / 4|Splits / 4|False merges / 6|Explicit rejects / 6|Abstain same / different / unknown|Unknown calls / 2|
|---|---:|---:|---:|---:|---|---:|
|Cell|2|2|5|1|0 / 0 / 0|2|
|Proximity|2|2|4|2|0 / 0 / 0|2|
|Visible overlap|4|0|1|4|0 / 1 / 2|0|

The positive and unknown gates passed. The false merge, missing opening rejection and only four explicit rejections fail the negative gates. The adjacent barriers share a goal and sit within the production proximity rule, yet their observed components are disjoint. Reverse changes the goal too, so the scored case alone cannot isolate the side check. A separate unit test removes that veto after observation.

## What navigation could supply

At the before-obstacle stage in brain/nav/travel/use.js the bot has its current position and target, with fallback Y for horizontal targets. The experiment uses explicit goals only. A contemporaneous scan could use brain/los.eyeOf, world.raycast and blockVisibleFrom to collect first hits in loaded terrain. The fixed fan is an active observation assumption. The bot need not already be facing the goal. The existing model stores rounded anchors and hit history, with no such sights. A later scan cannot reconstruct an earlier view. Missing chunks or incomplete observations would need to remain unknown.

Each stop here gets a separate test/nav.helpers makeSim scene. Only position, goal and 25 first-hit records or nulls reach the matcher. No search of unseen blocks or the other sight guides sampling. The helper samples collision shapes at 0.1-block intervals. Full cubes and flat floors simplify visibility. Eye-height overlap alone cannot establish foot clearance, support, a traversable route or the cause of a failed walk. No path was attempted. This small deliberately adversarial set measures pair decisions only, with no estimate of field prevalence, multi-hit behavior or travel benefit.

Keep production unchanged. Any new hypothesis about changed access would need independent evidence of passage clearance and fresh controls before reconsideration.

## Reproduction from the repository root

With dependencies available through NODE_PATH, run serially in PowerShell.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/barrier-falsification.js
node --test --test-concurrency=1 test/offline.barrier-falsification.test.js
~~~

## Follow-up on the opening

I compared the 25 first hits before and after the side opening from the same position. Four rays originally hit the removed stone. At +15 and +20 degrees the later scan recorded no solid hit. At +25 and +30 degrees it hit the next stone along the wall. The changed view was observable, but the five remaining shared blocks still earned a match. A missing eye-level hit alone cannot establish a walkable opening. The frozen result and thresholds stand.
