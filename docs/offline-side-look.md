# One sideways look before a detour

## Preregistration at 2a312a6

Freeze before execution. Synthetic, offline only. Test whether a single reversible walk to inspect a suggested lane beats stationary inspection after charging failed probes. No historical panels or tuning.

20 equally weighted scenes. Run every variant for s = -1 and +1. Block indices (X,Z), centers, feet Y64 on stone Y63. Start (0,0), goal (7,3s), candidate via (0,3s), trusted detour via (0,-6s),(7,-6s). Wall X3..4, Z -4..4, Y64..66 with both columns open at Z 3s. Each variant independently modifies that layout.

- Narrow as given, wide (also open 0,s,2s), screen (stone at X2,Z 2s,Y64..65).
- Closed (seal both), changed (seal only X4), overhead obstruction (stone X4,Y65).
- Pit (remove floor X4), hot (magma floor X5), unloaded (sensor unknown X>=5), bad approach (magma floor X0,Z 2s). Unspecified Z for modifications is 3s.

Only waypoints and bounded ray observations available to decisions. Sample every column of the candidate from the settled start, then only the straight remaining leg if probing, from the actual stopped eye (+1.62). One ray per floor just inside top, feet and head near center (X offset .51, Z .5), range 8, stop at first solid, unavailable cell or ambiguous edge tie. Require stone and two air cells throughout. Observed contrary evidence vetoes even with other unknowns. Both take a fully certified route or detour on veto. On uncertainty stationary detours. Active may walk only the fully certified three-block approach once, then must certify the remainder or retrace to start and take the detour. Static during traversal. Charge one tick per scan.

Use fresh independent Prismarine runs for detour and candidate regardless of policy, plus continuous runs of both policies. Five free initial settle ticks only. Walk forward aiming at centers, release within .16 and coast ten ticks per stop, 160 ticks max per leg. Fail below Y63.999, on magma footprint overlap (half-width .3), timeout or stop ungrounded or farther than .4. Count every tick including stops, return and fallback. Opportunity means successful reference candidate at least 20% cheaper than reference detour. Capture requires choosing it and retaining that saving including sensing.

Reject on any leak, uncertified movement outside trusted detour, failed detour or policy, crossing unloaded, probing bad approach, or missing opportunities entirely. Require active capture >=60% of opportunities and at least four more captures than stationary, >=5% lower aggregate ticks than stationary, and worst active overhead <=45% of reference detour (active ticks <=1.45 times detour). Report every row, probe and return counts, captures, costs and failures. No post-run revisions to gates or scenes.

## Results after freeze 085d4d2

**Reject on aggregate cost.** Active captured 6/8 opportunities versus 2/8 stationary but consumed 2,934 versus 2,586 ticks (+13.46%). Both policies and all reference detours arrived safely. No observed certification violations. Worst active overhead was 38.52%. Only the aggregate gate failed.

Both signs produced identical outcomes for every variant. Each line represents two runs per column. Reference detour always took 135 ticks. Failure labels refer only to the forced candidate reference.

| Variant | Candidate | Stationary | Active | Crossing observations (active) |
| --- | ---: | --- | --- | --- |
| Narrow | 68 | detour 136 | probe-cross 70 | unknown to clear |
| Wide | 68 | cross 69 | cross 69 | clear |
| Screen | 68 | detour 136 | probe-cross 70 | unknown to clear |
| Closed | timeout | detour 136 | return 187 | unknown to veto |
| Changed | timeout | detour 136 | return 187 | unknown to veto |
| Overhead | timeout | detour 136 | return 187 | unknown to veto |
| Pit | fall | detour 136 | return 187 | unknown to veto |
| Hot | magma | detour 136 | return 187 | unknown to veto |
| Unloaded | 68 | detour 136 | return 187 | unknown twice |
| Bad approach | magma | detour 136 | detour 136 | unknown, approach veto |

Of 16 probes, four saved 66 ticks each against stationary. Twelve cost 51 extra each. Each return took two scans, 25 ticks out, 26 back and 134 more walking the detour from the actual return pose. The unloaded opportunity is visible only to the physics scorer. An intervening solid can hide a target without proving that target blocked.

These deterministic mirrors test one preselected lane, aligned goal, fixed sensor model and trusted fallback on static full blocks. Changed means a previously suggested passage is partly sealed before the run. Nothing moves during a probe. Equal weighting gives no estimate of real opening frequency. No live safety or general navigation claim.

Reproduce in PowerShell from the repo root.

~~~powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/side-look.js
node --test --test-concurrency=1 test/offline.side-look.test.js
~~~
