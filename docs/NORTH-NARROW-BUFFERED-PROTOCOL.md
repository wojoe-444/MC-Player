# North-narrow comparison with buffered recording

This is a new, single development attempt on commit `723e360077a27b138c5119600784cde604e1d8cb`. The [earlier attempt](NORTH-NARROW-PROXIMITY-REPORT.md) remains invalid. Its three coverage gaps stand. No checkpoint, observation or arm from it enters this test.

## Entry and stopping rules

Use the [original protocol](NORTH-NARROW-PROXIMITY.md) in full, including the same course, seed, budgets, scoring and reporting. Use a clean checkout of the exact commit above. Start only after the coal trial has released the bed. Retain all precheck output locally. Run the dry run and both serial suites listed there, plus the serial offline.experience-route suite. Require all checks to pass. Use the original guarded development command exactly once with a fresh world and the normal exclusive lock. Yield on conflict.

After training, run off, on, contrast-reset, placebo-a and placebo-b in that order. Record the time of launch and supervise the 2,400-second gameplay deadline. If the runner is still stuck after five further minutes for cleanup, record an incomplete attempt, interrupt only the owned runner gracefully and verify child shutdown and lock release. Never remove a lock manually or launch another server while cleanup is uncertain.

Any abort, trace overflow, append error or drain timeout invalidates the attempt. Preserve partial records privately, identify the failed stage and leave unstarted arms unscored. No retries or changes between arms.

## Clock checks and failure controls

The [paired clock reads](DETOUR-TRACE-DELIVERY.md) measure wall versus elapsed clock drift at capture with a 100 ms tolerance. A slow file append after capture no longer separates those readings. The independent three-second coverage limit applies from launch through the final sample, including training. A 2.9-second interval alone is acceptable. A 3.1-second interval or a separate wall clock jump beyond tolerance must fail.

Require the [cleanup regressions](DETOUR-TRACE-CLEANUP.md) to show ordered survey acknowledgements and matching buffered training evidence under delayed writes. An unresolved append must fail within the injected drain bound on both successful and failed play. The production drain bound is ten seconds. An operating system write already in flight can still delay exit.

Report maximum observed gap and drift per completed session alongside dispatch, arrival, cost and control outcomes. An uninterrupted run cannot establish why the earlier interruption occurred. Only a fully audited comparison can support a conclusion about these walks.
