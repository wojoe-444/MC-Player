# Retry repair after the #469 blind spot

On 2026-12-12 the original policy exceeded the bound in all 12 development cases. The repaired policy exceeded it in none. Independent review and validation under #468 and #471 are outstanding. No scoring or release decision follows from this experiment.

## Paired evidence

The fixture and judge are unchanged from #469, challenge `bc-e582f99e146e`, scenario v1. Each cell lists the worst number of unproductive wood runs in any 60-minute window after the first hour, in dev-01 through dev-06 order. Three or more triggers the original check. All 24 runs reached 12 hours with zero reported boundary leaks. Jitter was 0.1, retry on, missions off. No runs skipped, no model calls or server costs.

| Policy and #469 code fingerprint | No restart | Every 45 minutes (15 restarts) |
| --- | --- | --- |
| 5386a8e, `ec24d7190cabf99f` | 5 5 5 5 5 5 | 7 7 6 6 7 7 |
| Repaired, `8525727492b1fdf9` | 2 2 2 2 2 2 | 2 2 2 2 2 2 |

[Paired rows](retry-445-paired.json) include the base SHA, numeric jitter seeds, onset times in milliseconds and step counts. First violations occurred around minute 148 uninterrupted and 145 segmented. Total wood failures went from 40 or 44-45 to 20. Every run still picked and ate 36 apples. Storage ran every hour but less often overall, from 104 to 95 uninterrupted and 134 to 117-123 segmented. Storage has no effect in this fixture. The picker parks repeated identical picks, so removing interleaved failures can affect cadence. We have not isolated the cause or measured useful storage throughput.

[Fresh calibration](retry-445-controls.json) used the saved challenge in memory. The candidate symptom was absent at both horizons. Off and shadow each triggered it on 6/6 seeds. No churn and working wood each triggered it on 0/6. The challenge remained calibrated with no problems. Historical files, thresholds, judge, quarantine and review requirements are unchanged.

## Reproduction

Run from the repair commit, Node 22.23.5 here. The comparison copies the harness into a disposable directory and substitutes only the two verbatim policy files from `test/fixtures/retry-5386a8e/`. Their Git blobs match `brain/autopilot/` at the base. This keeps the picker's hot reload and calibration fingerprint honest even with shallow history. The rest of the harness comes from the checkout, so compare fingerprints before attributing a later difference to the policy.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node test/retry-comparison.js
node -e "const C=require('./tools/offline/lib/blindspot-challenge'); const ch=require('./docs/experiments/blindspot-469/bc-e582f99e146e.calibrated.json'); C.calibrate(ch,{by:'retry-repair'}).then(({calibration})=>console.log(JSON.stringify(calibration,null,2)))"
node scripts/run-tests.js offline.blindspots offline.replay autopilot.retry autoretry trace-replay offline.repair offline.counterfactual
```

All eight test files passed. Calibration time and ID vary. The historical demo still has to fail on every long seed, pass short, attribute the horizon and calibrate. Current production must produce no blind spot on the same three six-hour test seeds. Separate picker tests cover urgency, whimsy, defaults, shadow, bounded walks and recovery. After three hours without wood the picker ignored a hidden log and an apple, then picked wood at the next eligible decision after a visible sighting or bag gain. The test supplies a successful result. It does not prove gathering physics.

## Scope and rollback

Only speculative new-item wakes are removed after escalation. Named needs, including object counts, still work. For wood target failures a gain or a new visible log in the existing sample also counts. An expired probe failing under churn retains the same escalation. No apple blacklist or window extension is involved. A resource outside the sample without a bag signal can wait until expiry (45 minutes once escalated), plus scheduler delay. Repeated real gains, dimension changes, stale or expired checkpoints and different failure codes can change the bound. A positive sighting does not guarantee reachability.

This is a decision simulation. It used no live data, held-out trials or Minecraft server. Before wider use independently check delayed recovery, useful unrelated throughput, alternate churn and restart timing, including restarts at expiry. The policy remains off by default. To disable holds use `AUTOPILOT_RETRY=off`. For source rollback revert the repair commit. Checkpoint v1 remains compatible in both directions, with a missing sighting treated as false. No migration or deployment was performed.
