# Repeated high remnant cleanup

Serial offline comparison against 127380b with the production chopper,
sight checks and treefarm finisher. The treefarm rig supplies movement,
inventory and physics. Ground pickup uses its proximity pickup. The
fixtures count completed handoffs from CHOP reports, independently
checking the world and bag.

Four visible oak logs at y72 through y75 over open air, feet at y64,
no scaffold or storage. Each sibling was a fresh start for the same
lowest log. The baseline dispatched cleanup four times. The change
dispatches it once. Both left four logs standing and collected zero.
Neither walked. Repeating with a three-log ordinary trunk and one
sapling also went from four dispatches to one, with three logs in the
bag and a replanted sapling in both runs. This measures dispatches,
not wall time or a saved journey. The failed-start bans and visibility
scans still run.

Only consecutive identical high columns qualify after an explicit
zero-cut no-scaffold result. The ground pass, permission checks and
normal target discovery still run. A different inventory, position,
obstruction, nearby drop, branch or lower log keeps the ordinary
handoff. Nothing is remembered across calls.

A failed ground dig on reachable floating wood was useful to retry.
Cleanup cut it on the second attempt. Suppressing the drop still gave
one cut but zero stock, so a cut count alone cannot establish supply.
New dirt after a failed handoff allowed the next start to recover all
four logs and all 20 dirt. New soil made cleanup refuse the tree.
Protection changes and cancellation stopped further cleanup.

Run from the repo root with the offline dependencies on NODE_PATH.

    node --test --test-concurrency=1 test/chop-remnant-dispatch.test.js test/treefarm.remnant.test.js
