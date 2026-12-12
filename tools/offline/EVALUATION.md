# Paired offline evaluation (#442)

This is an opt-in library. The bed still uses the legacy compare function and its existing verdict cache. No automatic deploy or rollback decision uses this report.

## Inputs

Call evaluate(candidate, baseline, plan) from tools/offline/lib/score.js. Pass the report to evaluationTable for Markdown. Declare the non-empty plan before running either side. Each row specifies these fields.

    {
      "scenario": "iron-shaft-round-trip", "version": "fixture-v1",
      "terrain": "flat-v1", "profile": "ozo-profile-hash",
      "partition": "acceptance", "seed": 7, "repeatIndex": 0,
      "limitSeconds": 900, "dependencies": {"java":"21", "game":"1.21.6"}
    }

Each suite needs a full commit SHA and runs array. Each run independently records its commit, all trial fields, id, positive seconds, pass, checks with unique id and boolean ok, and flags from scenarioResult. Include critical=true on mandatory checks. The invariants object records fairPlay, property, approvedJobs, permissions and freeTime as observed booleans. Missing evidence must remain unknown. Never fill these from the plan or assume success. Record aborts and setup failures even if no samples exist.

Optional metrics are missionComplete, stewardship, cooperation and learning (booleans), completionSeconds, recoverySeconds and modelSpendUsd (nonnegative), and interventions (nonnegative integer). Unknown on both sides stays null. One-sided observations hold promotion. Duration is elapsed exposure, not mission completion. The evaluator can read pit recovery and cleanup checks directly. Only idle flag weight explicitly attributed to free time is discounted.

## Interpretation

The unit of evidence is a seed. Sum paired pass changes within each seed and count the sign once. An exact two-sided sign test excludes ties and assumes independent seeds with exchangeable outcomes under the null. Six wins and zero losses give p=0.03125. Repeating one seed six times cannot do this. The test measures direction, not effect size. Freeze the sample size in advance and keep acceptance seeds out of tuning. Repeated selection against one holdout invalidates the nominal error rate.

A candidate breach blocks even an otherwise incomplete comparison. Missing trials, inconsistent checks or mismatched conditions yield incomplete. Significant net losses yield worse. A better verdict requires p below 0.05, matched acceptance evidence on distinct pinned revisions, verified rules and no measured regression. Any worsening metric, including small timing changes, is conservatively held for review. No evidence of a difference also means review. Both-sided absent optional metrics provide no evidence of improvement in those dimensions.

## Integration checklist

1. Adapt #440 manifests and full run artifacts at the bed boundary. Legacy compact suite rows omit evidence. Do not synthesize missing observations. Include plan and evaluator versions in cache identity.
2. Preserve the JSON report alongside the Markdown summary in the fixer. Keep blocked, incomplete, review and worse distinct. Only eligible=true can satisfy this evidence check. Other required checks still apply.
3. Before enabling in the deployer, test each verdict end to end. Preserve current live-world precedence and approval rules. Never interpret missing or ambiguous evidence as a successful deploy or an automatic rollback.
4. Run node --test test/offline.evaluation.test.js test/offline.bed.test.js. These fixtures use no game or network.
