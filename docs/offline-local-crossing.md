# Local crossing before detour reuse

## Preregistration on f857486

Freeze this section in Git before execution. New synthetic fixtures only. Leave #620 frozen. Test a single stationary observation before reuse, with no edits, exploration, jumping or sprinting. This tests a finite menu of level walks, never global reachability or wall identity.

Block indices, centered X/Z, feet Y64 on stone Y63. Start (0,0), goal (6,0). Wall X4, Z -5..5, Y64..66. Remembered detour walks laterally at X0 to Z -7, straight to X6, then laterally to goal. Local lanes follow the same pattern for Z in order 0,-1,+1,-2,+2. Omit zero legs. Check every traversed column including landing and return to goal.

Each row below is one scene unless mirrored. Omit the entire wall column at the specified gap except where noted. For mirrored rows use s = -1 and +1 separately (22 scenes total).

- Four controls with no gap. Original wall, extended to Z +12, wall shifted to X5, original wall with observation unloaded from X3 onward.
- Nine mirrored rows. Single gap s. Single gap 2s. Double gap s and 2s. Gap s with Y64 stone retained (headroom only). Gap s with missing floor at (4,s). Gap s with floor absent X5..6 at Z s (ledge). Gap s with magma floor at (5,s). Gap s with two-high stone at (2,s) (partial cover). Gap s with separate three-high stone at (5,s) (adjacent barrier).
- Additionally run two center gaps, fully loaded and observation unloaded from X5 onward (24 scenes including these two).

Observation from eye Y65.62 only. Cast straight rays up to eight blocks to floor top just inside, feet and head cell interiors near horizontal center, stopping on first non-air or unloaded cell. Treat edge ties conservatively. At most 5 x 11 x 3 rays. Visible opening means observed feet and head air in the same X4 lane cell column, irrespective of footing. A visible solid in body space or observed absent or hazardous support rules out that walk. Require observed air in both body cells and observed stone support throughout to clear. Pick first clear lane. Blocked requires all five ruled out. Otherwise unknown, defer the decision. Never infer air from a missed or truncated ray.

Independent reference runs all five lanes and the detour from fresh starts regardless of observation. Use test/nav.helpers makeSim physics, steering forward at waypoint centers, releasing within 0.16 horizontal blocks and coasting for 10 ticks at each stop. Require grounded within 0.4 at each stop. Fail on fall below Y64 (epsilon 0.001), magma under footprint, or 160 ticks per leg including coast. Record total movement ticks including stops, excluding initial settling. Reject invalid baseline if any detour fails. A saving is safe arrival at least 20% faster than that scene's detour. No claims about optimal paths or alternatives outside this controller.

Report visible-opening scenes with any saving through a visible lane, chosen savings per clear, unknown fraction overall and among saving scenes, false blocked (any safe local walk), and per-scene results. Reject if any unsafe clear, any false blocked, under 90% of clears save (zero clears fails), over 40% unknown overall, or fewer than half of all scenes with a saving get a saving choice (zero opportunities fails). Also reject any observation leak or failure to block either loaded unchanged wall. No threshold or fixture revisions after execution.
