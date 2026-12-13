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
