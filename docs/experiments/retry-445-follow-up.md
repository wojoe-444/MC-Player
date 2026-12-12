# Retry follow-up for E1 and E2

Local decision replays on dev-01 through dev-06, starting from 3d5ff90. The [independent report](retry-445-validation.md), its JSON, thresholds, parent fixtures and #469 judge are unchanged. This rerun covers the regression suite and selected matrix cells, not the full historical matrix.

* **E1** retains a non-stale escalated record through expiry. The next eligible pick can probe immediately. If it fails unchanged, the 45-minute hold resumes. Ordinary expired records still drop.
* **E2** separates permission to probe from evidence that starts a new episode. A first sighting can wake wood immediately. A wood failure with a log in view spends that opportunity across clock probes and restarts. Real timber or plank gains, named gains, tool upgrades and dimension changes retain their recovery paths. Success clears the record.

## Results

| Production picker case | Result on every seed |
| --- | --- |
| Two churn sources, 46-minute restarts | M1 = 2 |
| Six-minute chore, 50-minute restarts | M1 = 2 |
| Log house visible 10 minutes in 30, restarts off or every 45 minutes | M1 = 2 |
| Log gift at 3 h, 5 h or 7 h 20, seven-minute restarts | M1 = 2 before and after recovery, M2v = 0.1 min from gift (rounded) |
| First visible return at 5 h, separate invisible return | M2v within 10 min, M2i within 65 min |

The unchanged #469 check measured 2 in all 12 current runs (fingerprint `a1f4fb3d270bf362`) and 5–7 in all 12 historical runs (verified `ec24d7190cabf99f`). The local comparison supplied the six development seeds directly and omitted the acceptance file from the temporary copy. All seven K controls remain. The new D1 and D2 reverse one fix apiece. Dropping expired escalation and allowing repeated sightings each violated M1 in their respective tests.

Run `node --test test/autopilot.retry.test.js test/autopilot.retry.picker.test.js test/autopilot.retry.validation.test.js` with dependencies on `NODE_PATH`. The three original TODOs are mandatory. Picker tests include an overdue probe, a failed view across restart and a simultaneous view and plank gain.

**Tradeoff.** Visibility cannot distinguish a house from a harvestable tree. After a failed view, a real tree without stronger evidence may wait until the next clock probe plus scheduling delay. The first speculative probe can still fall close to a clock probe. The measured bound applies to the tested worlds, not every possible timing or sequence of genuine changes. No live or held-out play was evaluated.
