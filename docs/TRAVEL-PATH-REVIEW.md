# Reviewing a difficult project approach

Set `BOT_PATH_REVIEW=on` to retain crossing evidence with normal travel recording.
With the project runtime loaded and in `on` mode, inspect `G.projects.pathReview()`
locally. It returns one current suggestion or `null`. Repeated reads neither queue
nor announce anything. No scheduler, free-time budget, job, permission, or
project state changes. No coordinates, identities, labels or inventory leave
the query in its result.

The owner can put `"path-review": "denied"` in the existing project approvals
object to veto every suggestion. Review reads it afresh, including after restart.
A denied root approval, revoked scope without another valid grant, declined or
inactive project, missing identity match or unreadable approvals also disqualify
the corresponding review. A project grant establishes a reason to travel only.
Even a positive review confers no right to edit terrain.

## Evidence and costs

The existing desire-path code already proposes dips, bumps and shovel paths
from verified geometry. Its separate authorization check requires an agreed
job. Review reuses the bump detector and verified proposal list. It never calls
the authorization or construction machinery. Dips and paving lack a comparable
local cost estimate here.

Each recorded walk contributes at most one observation per directed segment.
The slowest straight bump crossing must beat both the forward model's normal
walking time and the pace elsewhere on that walk in elapsed ticks. Stationary
intermediate samples disqualify the walk. A different bump, an easy walk, a
block or following a route without local timings resets the streak. The existing
world/player travel file keeps at most 12 observations per segment. Review uses
only the last 24 hours and requires every endpoint within four blocks of the
same active solo project's approved root site.

For the next day assume half as many trips, rounded down. Credit a quarter
of the smallest measured excess, capped at ten ticks per trip. Charge 20 ticks
for work, ten ticks for one stone shovel use and the forward model's round-trip
walking estimate from the current position. Only positive balances qualify.
The candidate must still be nearby, isolated dirt with clear sides and solid
footing. Missing protection or hazard checks, protected cells, unknown terrain,
nearby hazards or recent incidents suppress it.

## Synthetic check

Run `node --test --test-concurrency=1 test/travel.review.test.js`. The fixture
drives physics ticks through the real recorder and project runtime. A six-block
crossing takes 120 ticks against a 48-tick baseline. Nine walks forecast 40
ticks saved and yield nothing. Ten forecast 50 against 46 ticks of cost,
leaving four ticks. A faster crossing withdraws the suggestion. Uniformly slow
walking produces none. The tests also reopen both stores and exercise refusal.

These are assumptions about future demand and recoverable delay. Sampling can
miss a bump, and correlation cannot establish what removing it would save.
There is no live yield measurement. This inspection runs only on request.
