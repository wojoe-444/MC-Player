# Matching repeat obstacles at grid edges

Set `BOT_ROUTE_OBSTACLE_PROXIMITY=on` when attaching travel to enable the matcher. The equivalent network option is `obstacleProximity: true`. The route switch remains independent. Use `BOT_ROUTES=shadow` for a decision without dispatch. Unset the proximity switch and reattach to restore ordinary 12-block cell lookup. This does not undo saved hits or clear cooldowns.

## Identity

Default lookup still uses the ordered horizontal cell pair. With proximity enabled, the model checks the current obstacle map (normally capped at 120) against each record's first rounded endpoints. The goal must match in all three coordinates and the start must have the same elevation. Starts may differ by at most four horizontal blocks in Euclidean distance. For distinct starts, both horizontal vectors toward the goal must have nonzero length and cosine at least 0.95 (about 18 degrees apart at most). These are conservative heuristics at integer precision. Two nearby barriers approached alike can still look identical. The model has no observation of the actual barrier.

The same bounds apply inside a cell. An exact rounded start wins even if its key has a suffix and the original cell key was evicted and recreated nearby. Within each group (exact or approximate), prefer the compatible cell key, then the closest compatible anchor, then lexical key order. A conflicting occupied cell gets a separate key suffixed with the rounded endpoints. Legacy lookup ignores those suffixes. No migration runs and previously split histories stay separate. Old counts may already include coarse matches that cannot be reconstructed.

The first position, first timestamp and key stay fixed. Reads, increments, route failures, cooldown, successful resolution and evidence all use the same resolver. There is no alias cache to survive eviction or invalidation. The matcher never adds two records' counts together. Matching across a cell edge can reach the hit threshold sooner. Separating encounters within a cell can delay eligibility. Route scoring is unchanged.

Only the cooldown check also honors deadlines from starts one rounded block above or below the current start, with the same horizontal distance, bearing and goal XZ checks. An explicit goal must still match the stored goal Y. For a horizontal goal, the stored goal Y can also equal its own start Y because the planner substitutes the bot's current height. The saved coordinates cannot distinguish that fallback from a same-height explicit goal. This can delay a genuinely different nearby walk until the latest matching deadline expires. The check never copies a deadline, combines failures or extends the range through intermediate hits. Each floor keeps its own hits and outcomes.

## North-narrow replay

The field report (`git show a03b595:docs/DETOUR-FIELD-2026-12-12-50f7554.md`) and saved network records show a training timeout at (-31, 64, 1) followed by a stuck revisit at (-31, 64, -3), both toward (28, 64, 0). The saved retained map has two one-hit entries. For each mode I parsed the north-narrow checkpoint network into fresh memory with a no-op save, used the recorded revisit timestamp 1797132079717, eight bread, a synthetic daylight reading of 1000 and no hazard provider. I ran production `plan.route` and `createUse().prefer` in shadow mode. The checkpoint bytes were unchanged.

* Default lookup returned zero prior hits and recorded hit one at `-3,-1>2,0`. The decision stopped before planning.
* Proximity returned one prior hit and recorded hit two at `-3,0>2,0`. Shadow selected s3, s5, s7, s9, s11 and s13. Direct planning returned those same six legs in both modes, with 1439 estimated ticks and 1795 worst-case ticks.

This checks the decision on a detached network. It provides no new gameplay, arrival or cost measurement.

## Serial regression command

```sh
node --test --test-concurrency=1 test/travel.obstacle.test.js test/travel.evidence.test.js test/travel.model.test.js test/travel.use.test.js test/travel.plan.test.js
```
