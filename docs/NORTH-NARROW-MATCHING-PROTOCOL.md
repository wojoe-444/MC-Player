# North-narrow retrospective matching protocol

Frozen before opening stop observations, with production code at 1acfc3f2.
Use only existing offline development north-narrow detour series and proximity
attempts. Take one independently initiated plain baseline/off encounter per
attempt (first documented terminal obstacle), crossing each with every
documented training first-hit anchor from a different attempt on this route.
Exclude repeated snapshots, copies, within-run retries, interventions and
identical persisted starts. Count independent attempts separately from unique
geometry. Require attributable start XYZ at stop and original target including
direction and height semantics. Do not substitute a walker stall, cell center
or truncated trace. Separate invalid sessions and missing provenance from the
primary set. Show recoverable invalid-session geometry separately.

Use a fresh in-memory production network per anchor and read obstaclePair
without adding probes. Tabulate prior hits for cell only (split), proximity
only (merge), both and neither by anchor and pooled. Pairings sharing a stop
or anchor are dependent. Test both / (both + split) >= 1/2 descriptively,
undefined for zero denominator. No tuning, inference or route success claim.
Compare off samples 259–260 with walker stalls on recorded wall times,
distinguishing interval overlap from nearby events and causal attribution.
