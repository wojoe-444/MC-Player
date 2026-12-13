# Sealed light-home searches

Keep the current walks. On 44c52c3, the sealed 70-site fixture made 140
real searches, each expanding only the start node. A test-only experiment
kept every site search and checked the live movement neighbors just before
setting each unsatisfied fallback hop. With zero neighbors it finished the
hop through the navigator as a no-path failure.

That replaced 70 searches with 70 probes. Both versions expanded 140 nodes
and took 323 simulated ticks. Median wall time for the lighting pass was
about 254 ms in both versions (ten runs each after two warmups each,
alternating order, measured with process.hrtime.bigint). The simulator
uses a virtual performance clock. These timings describe offline work only.

Run `node --test test/light-home-navigation.test.js` for the baseline
counters and reachability cases. A sealed cell can open between sites.
Even an empty composite path can hide a useful partial walk that reveals
new terrain. Keep individual failures and recheck the current world.
