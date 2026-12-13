# Early timber behind stone, 2026-12-13

On 7c3f232, the only remembered oak stood in a no-dig circle at (-10, 0).
A stone screen at x=6 hid a five-log oak at (16, 0). Removing the remembered
oak from memory alone made scout eligible. With it remembered, three calls
to G.step across the failure cooldowns each reported "wood: no unprotected
tree in sight". The bag gained zero logs and the bot moved zero blocks.

With the change, the first step delivered five logs. The next pick made a
wooden pickaxe, axe and sword at the nearby table, leaving one log. Total
horizontal travel was 17.66 blocks across one plain approach and one pickup
request interrupted by collection. Only oak logs and leaves on the far side
were dug. No further step in the test profile wanted to run.

The fixture uses the production picker and step accounting with a synthetic
assistant profile limited to wood, wooden-tools and scout. It uses production
skills, plan, pathfinder, physics and recipe selection. The voxel world,
clock, drops, inventory transactions and table lookup are simulated.
Unreachable cases inject failed goto results. Three failed cycles retain
20/40/60 second cooldowns. Three blocked destinations take two attempts
then one, with no repeat. A base marked established initially caused 38.46
blocks of wasted travel via upper logs in development. Requiring soil below
the new destination eliminated that trip. With wood choice enabled, checking
remembered ownership before departure also removed one walk to a trunk the
chopper would refuse on arrival. Farm refusal, a full bag, only a
protected tree, a banned base and an out-of-zone trunk also gave no travel.

The fallback requires a refusal from this chop and insufficient materials
for the first pickaxe. It keeps the 60 loaded positions within 64 blocks,
two plain attempts of up to 45 seconds each and existing bans. The chopper
still checks the connected group on arrival. A hidden protected branch can
still cost a fruitless approach. Timber beyond the candidate list, including
the distant layout in review 208e594, remains undiscovered by this step.
No changes to scouting, wood-stock, project permissions or retry policy.
This isolated result does not measure a full autonomous campaign.

## Replay from the repository root in PowerShell

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$files = Get-ChildItem test -Filter 'fix-*wood*.test.js'
node --test --test-concurrency=1 test/autopilot-movement-waste.test.js test/autopilot.wood-choice.test.js $files.FullName
```

125 passed serially offline. To reproduce the baseline with the same fixture,
use the parent goals.js and run the positive case for three wood steps,
waiting until G.cool.wood between failures in simulated time. The committed
positive assertion expects five logs immediately after the first step.
