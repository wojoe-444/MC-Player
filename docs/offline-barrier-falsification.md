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
