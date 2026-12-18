# brain/mobdrops: collect, sort and store a mob farm's drops (CIV-21, #736)

Opt-in. Nothing runs until Walter names the chests and says `mob drops start`.

```
mob drops collector 10 58 10 [and 11 58 10]   the farm's collection chest (a second cell for the other half of a double chest)
mob drops from farm                           use the chest of the bot's own mob farm (brain/state/mobfarm.json "chests")
mob drops store bone 6 58 13                  one chest per kind; "mob drops store other X Y Z" takes every drop kind without its own chest
mob drops supplied 4 bone                     "I put 4 bones in the farm's chest by hand": the next 4 that arrive are never credited
mob drops plan                                what goes where; changes nothing
mob drops start | mob drops status | mob drops stop    (stop closes the job)
```

**What it relies on.** The farm already exists: its spawning space, its drop and whatever kills the mobs are a declared prerequisite that a person
built (or the bot's own mob farm build did). This job never builds, repairs, digs, places or fights. The mob farm's kill routine
(`brain/autopilot/mobfarm.js`) is unchanged. The job checks by looking that every collection cell is a chest and that a hopper sits on one of them.
If that is missing before commissioning, the run stops with `prerequisite` and the job stays open. If it goes missing later, the run stops with
`farm-changed` and the job closes.

**A collection.** The idle routine collects once every 10 minutes while the job is open. The bot reads the farm's chest and takes every mob drop
that has a sorting chest. Then it reads the farm's chest again, stores each kind in its own chest and reads that chest back. It uses the iron
farm's io (`brain/ironfarm` `makeIo`): it walks with digging off, stays in the work zone, and needs reach and line of sight for every chest.
`S.fetch` refuses private chests. Kinds without a chest stay where they are. Items that are not mob drops (dirt, gear, anything with data) are
never taken.

**Where each unit came from** (`ledger.js`). The ledger tags every unit the first time it is seen and keeps the tag through the bag to the chest:

| source | what it is | credited |
| --- | --- | --- |
| old | in the farm's chest when the job was commissioned. Sorted like the rest. The sorting chests' own contents are read then too and are never moved. | never |
| fixture | arrivals a person declared with `mob drops supplied N kind`. A declaration can only lower credit. | never |
| unattributed | the farm's chest held fewer units than last seen (someone took some, so what is left is a mix), or a read failed (nothing says what came in meanwhile). Also units a sorting chest gained beyond what the bot put in, and units that left the bag but never showed up in a chest. | never |
| fresh | new deliveries: units that arrived between two observed reads, beyond any declared supply | once a sorting chest is seen to gain them |

When only part of a batch fits, the uncredited sources count as stored first (old, fixture, unattributed, then fresh). The bot's own units of a
kind are never stored: the job stores only as many as its ledger holds, and the ledger is only ever trimmed to the bag, never grown.

**Renewal.** A kind renews when it arrives after a read that saw none of it, and reaches its chest as credit in the same collection. After two
renewals a kind is marked renewable in the job's state (`unlocked`), and only that kind: one delivery is not renewal. This is an observation of
this farm. It is not a registry status, and it certifies nothing. `report()` in `cycle.js` keeps three lists apart: fixture (declared supplies and
assumptions), measured (old stock, new deliveries and unattributed as separate groups), and what certification still needs.

Stops that close the job: `farm-changed`, `unreachable`, `dry` (6 collections in a row with no arrivals), and errors. Stops that keep it open:
`prerequisite`, `output-full`, `bag-full`, `waiting`, `collected`. When a stop closes the job while the farm's drops are still in the bag, the
stop line says so ("7 bone from the farm are in my bag; "mob drops start" stores them."). A sorting chest out of reach does not keep the other
kinds from their own chests: every chest in reach is filled first, then the run stops `unreachable`.

**Double chests.** A double chest is one inventory. Walter may name one half or both; the hopper may sit on either half, also the one he did
not name (the other half is read from the chest's own `type` and `facing`). A run that is cancelled or paused leaves the job open and idle, so
the idle routine (or the scheduler's resume) comes back to it, also when the cancel came before the run's first stop.

**Known limits.** An undeclared item put into the farm's chest by hand between two reads still reads as a new delivery. Telling the two apart
needs a server kill or drop counter. The mob farm's kill routine also empties the farm's chest when it is nearly full. If it does so between two
reads, this job sees fewer units than it left and calls the rest unattributed, so it never over-credits but may under-credit. Building an
isolated farm from a supplied settlement (the other half of #736) is not done here.

Proven offline only (`test/mobdrops.test.js`, mock world): the ledger, old stock in both the collector and the sorting chests, repeated deliveries
sorted by kind and credited equal to the mock's drop ledger, declared hand inputs, a disturbed window, a failed read, extra units in a sorting
chest, partial stores, per-kind renewal, the bot's own units, foreign items, prerequisites, dry and changed farms, stop and resume, the commands,
reuse of the mob farm's chest and loading through `brain/index.js`.

Proven offline on real physics (`test/mobdrops-and-lighting-physics.test.js`: real mineflayer-pathfinder, prismarine-physics, the production
Navigator with `escalate: true`, the autopilot body skills, brain/ironfarm `makeIo`, a crosshair-on-the-shape sight rule and 4.5 reach for every
open, double chests as one 54-slot window, the vanilla lid rule): commissioning and four collections through a doorway, a pillar and a 1-wide
corridor, credit equal to the farm's drops with declared hand inputs and old stock kept out, a hopper delivering while the bot reads, the bot's own
bones untouched, foreign items left in the collector, renewal after two refills; one named half with the hopper on the other; the collector and a
sorting chest walled off by a player (no dig, with a mutation check that the escalating walk would dig); a sorting chest recessed beside a hopper;
a lid under a full block (bounded open timeout, no dig); a cancel while carrying old and new drops and the idle routine's return; a nearly full
sorting chest. Not proven on a server: a real farm, real hopper timing, real window latency, chunk loading, server-side inventory desync.
