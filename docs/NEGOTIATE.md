# Negotiating requests and keeping agreements: two independent players trading through the shared board (issue #463, roadmap #439 R4 Society)

Status 2026-12-11: **built and tested with fixtures only (two independent agents on one real board journal, each with its own real promise ledger); never run against a Minecraft server, and the physical hand-over is untested in the world.**
Base: main at 8905103 (includes #485, the shared board). Depends on #462 (the board, [SHARED-BOARD.md](SHARED-BOARD.md)) and #450 (per-player promises, [EXPERIENCE-MEMORY.md](EXPERIENCE-MEMORY.md)).
Code: `brain/negotiate/` (`engine.js` the rules, `lines.js` the words and the chat budget, `handover.js` the one world act, `index.js` the module with its chat commands and pilot options, `meta.json`),
a small additive `need` field on promises (`brain/memory/consolidate/model.js`), a `trade` passthrough in `brain/profile.js`, and the bed's opt-in (`campaign create --board --negotiate`: `tools/offline/{bed.js,lib/campaign-run.js,lib/runner.js}`).
Tests: `test/negotiate.test.js` (15, the engine on real boards), `test/negotiate.module.test.js` (6, the module, the chat and pilot doors, the profile policy, the bed flag), helpers `test/negotiate.helpers.js`.

## What it is

The board (#462) holds what each player *chose to publish*. This module is the first thing that **uses** it: a player asks, the other answers with what it can really spare, the first accepts or says no, either can call it off, and the hand-over
is counted by **both** bags before anything is called done. Both players keep their own promise in their own memory and close it with an honest reason. Nothing is shared except the board folder.

### The conversation, as board records (each written only by its speaker; the board refuses anything else)

| step | record | who |
| --- | --- | --- |
| need | `request` (topic `trade`, item, quantity, `body.min` = the least I would take) | the one who needs it (a registered *want*: Walter's chat, the pilot option, or another module through `bot._negotiate.want`) |
| answer | `offer` addressed `body.to`, answering `body.re` = the request id. **Full** if the spare units cover it, **partial counteroffer** (`partial: true`) of exactly the spare units otherwise | the one who has it, by itself, without being told |
| refusal | `fact` `trade.no` with a reason from a fixed list (`unavailable`, `declined`, `too-little`, `busy`, `changed`, `cancelled`) | whoever says no: an owner that cannot or will not trade, a taker that finds the counteroffer below its minimum |
| acceptance | `hold` on the offer (units = what it takes, at most what is left and what it still wants) | the taker; it is also the moment both sides write their promise |
| cancellation | taker: `release` of its hold; giver: `revoke` of the hold and `retract` of the offer; plus a `trade.no` (`cancelled`) | each only its own side, only before the hand-over |
| hand-over | `trade.gave` (my bag went down by the agreed units) then `trade.got` (my bag went up) | giver, then taker, each about its OWN bag |
| fulfilment | `fulfil` of the hold | the offer's owner, only after it saw the taker's `trade.got` |
| doubt | `trade.dispute` (`not-received`) after the grace time | the taker, when the giver said it gave and the taker's bag did not rise |

A hold is a note of intent and never permission (`permission: false` everywhere, as on the board). The hand-over is a separate world act (below).

### Actual quantities and no double promises

`spare(item) = bag − keep (profile) − units promised in other open promises (the new promise field need) − units already reserved for agreements − units already offered but not yet taken`.
The offer's quantity is `min(asked, spare)`: a partial glass counteroffer is exactly what the bag can back after the player's *own* commitments, not the bag. A second request for the same stock is answered with a refusal, not a second offer
(a test with three players: one offer of 8, one refusal, one promise). One open agreement per (teammate, item, role) so a promise is never ambiguous. `maxPerTrade`, `maxOpenOffers`, and a **never-traded list** (tools, weapons, armor, buckets, food, beds,
arrows, pearls: CLAUDE.md rule 4 keeps a stack of food and rule 2 keeps lava away) apply to every answer, whatever is asked.

### Promises are the licence to agree

The moment a hold exists each side writes ONE promise into its own memory (`give 8 glass to smeo` with `need: {item, n}`; `collect 8 glass from ozo`), and closes it with a reason, by one rule:

* **kept**: verified by its own bag and the teammate's confirmation on the board (giver: its bag went down and the taker said `got`; taker: its bag went up after the giver said `gave`);
* **broken**: I did not keep it (I called it off, or my stock fell below what I promised);
* **released**: the other side called it off, or the reservation ran out, or the two sides never agreed on what happened.

No ledger, no agreement: if the player's memory is not available no offer, reservation or hold is made, and a hold whose promise cannot be written is let go at once (tested). `bot._memory.experience` is the player's own file; the teammate never reads it.

### Reconnect and a changed inventory

The state file `negotiate.json` (the bot's own state folder, checkpointed with the bot) holds only private bookkeeping (baselines, counters); **the board is the truth** for what exists. Every tick a bot first
1. **adopts** what the board says is its own and its state does not know (a crash between the board write and the save): holds on its offers become giver agreements, its holds become taker agreements, its live requests become asks; the promise is *again* the same open promise, never a second one (tested by deleting both state files);
2. **steps every open agreement**: the hold gone (cancelled, revoked, expired, rolled back by a checkpoint restore) closes the promise with the matching reason; a giver in the middle of a hand-over whose own bag already shows the items gone announces it and finishes (tested);
3. **checks its stock against what it promised**: if the bag fell (items used while it was away), the newest agreements are revoked as *broken: my stock changed*, a `trade.no changed` is left on the board, and the remaining offers are shrunk to the new spare. The taker then sees a smaller counteroffer and accepts it only if it is at or above its minimum; the same promise is *reopened with the new numbers* (a small fix in `promiseMake`: a reopened promise takes the new text). Tested both ways (a smaller and a larger bag after a restart).

## Chat, pilot, free time

* **Chat (Walter's words only).** `trade status`, `ask smeo for 20 glass`, `offer 8 glass to smeo`, `cancel trade`, `trade handover`. They are ordinary `api.commands`, owner only (a second lock inside the handler besides the dispatcher), and the bot may say no in its own words ("I can't spare any of that right now.", "I don't trade that away.").
* **What the bot says about trades** is templates about **its own act** (`lines.js`): "Smeo, I can only spare 8 of the 20 glass.", "Thanks Smeo, I'll take 8 glass.", "Smeo, I've handed over 8 glass." The teammate is only addressed ("Smeo, ..." or "thanks Smeo"); no template says what the teammate wants, decided, accepted, refused or promised. A test checks every template and every line of a whole conversation.
  The bot never reads the teammate's chat as an act: only the teammate's own board records count.
* **Chat limits.** `api.say` (one line per 1.2 s, duplicates dropped) plus a budget: one trade line per 8 s, 12 an hour, no repeated words within 10 minutes. A held-back line changes nothing: the act is already on the board. A bot with none of the item says its no on the board only, in no chat line (three-player test).
* **Pilot.** Two options are added to the director when the module is on: `trade-ask` (instant, publishes one request for a registered want, spaced by `reaskTicks`, at most `maxAsks` tries, no more than `maxOpenAsks` open) and `trade-handover` (not instant: the director runs it only when nothing is running, Walter has been quiet and the rate limits allow).
  The test drives a real `createDirector`: while the autopilot task is running (its whimsy step is part of it) the hand-over does not start; when idle it does. Answering the board is a 2 s tick that **moves nothing** and submits no scheduler task, so it takes nothing from the free-time slot (CLAUDE.md: part of the bot's time is its own).
* **No voice for the other.** The module has no way to write a record for another writer (the board refuses: `not-owner`), to promise for another player, or to read another player's memory or bag.

## The hand-over and the verification

`handover.js` is the single world act: if the teammate is already within 4 blocks, in clear sight (`api.canSee`), the bot is awake and not holding lava, and the items are in its own bag, it looks at the teammate and tosses exactly the agreed number. It never walks, digs, places or opens anything.
**The engine does not believe the toss**: it counts what left the giver's bag (`trade.gave`), the taker counts what arrived in its own (`trade.got`, only after it has seen a `gave` and only if its bag rose by the agreed units above a baseline that only moves down when it uses items), and only then the giver `fulfil`s on the board. When the giver says it gave and the taker's bag did not rise within `graceTicks`
(1200 ticks, a minute) the taker publishes `trade.dispute`; nobody fulfils or calls it kept, and both promises are released with an honest reason when the reservation runs out (tested with a toss that "lost" the items).

## How it is switched on

```
bed.js campaign create NAME --scenario S --bot ozo,smeo --board --negotiate     opt in (needs --board; recorded in the campaign config)
```
The runner then gives each bot `BOT_NEGOTIATE=1` and nothing else (an inherited `BOT_NEGOTIATE` is stripped, like the board's variables). The module is **inert by default**: without `BOT_NEGOTIATE=1` and `bot._board` it returns nothing, defines nothing, registers no command and no pilot option; `BOT_NEGOTIATE=0` forces it off.
Live play is untouched: the module is in `MODULES` after `board`, and the live bot has no board. Profile policy (optional, `bots/<bot>/profile.json`): `"trade": { "keep": { "glass": 4 }, "never": ["lapis_lazuli"], "maxPerTrade": 32, "enabled": true }`.

## Evidence (this commit, local only)

All of it by `node --test` with `NODE_PATH` pointing at the main checkout's `node_modules`; no Minecraft server, no acceptance seed, no live state, no network. The two bots in every test are separate objects that share only the board folder; the board is the real journal and lock, the promise ledgers are the real `brain/memory/consolidate` store, one folder each.

| acceptance criterion | test | what it shows |
| --- | --- | --- |
| Partial glass offer from actual quantities | `negotiate.test.js` "a partial glass counteroffer ..." | Ozo has 17 glass, 9 promised to Walter in its own ledger: spare 8; Smeo wants 20 (min 5); the offer is 8 (`partial: true`), addressed and linked to the request; Smeo takes 8; one promise in each ledger, none made by the other; the spare is now 0 |
| Fulfilled trade | "a fulfilled trade ..." | hand-over by a test adapter that moves the numbers; promises stay open until the taker's own bag rose; then `fulfil`, offer closed with 8 consumed, both promises kept with their own reasons, journal verifies, 0 ignored |
| Disagreement (refusal) | "a disagreement ..." | Smeo wants all 20 or nothing: it declines Ozo's 8 with its own `trade.no`; Ozo retracts the offer; no promise anywhere; the 8 are spare again; no re-asking, re-offering or re-refusing afterwards; bread is refused whatever is asked |
| Disagreement (dispute) | "a hand-over that never arrives ..." | the giver's bag really went down, the taker's did not rise: `trade.dispute` after the grace time, no `fulfil`, offer not consumed, both promises end *released: ended before both of us confirmed* |
| No double promises | "nobody is promised the same glass twice", the first test, "promises are the licence" | three players: one offer of 8, one refusal, one promise; a stray hold on someone else's offer is revoked; no ledger, no agreement; a ledger that refuses a promise makes the hold be let go |
| Cancellation | "cancelling ...", "after the hand-over nothing can be cancelled" | the taker's cancel (promise *broken*, giver's *released*) and the giver's cancel (the other way, offer taken back so it is not accepted again); after the hand-over a cancel is refused |
| Reconnect and changed inventory | "a changed inventory after a reconnect", "... in the giver's favour", "a crash after the board write", "a restart in the middle of a hand-over" | stock below the promise: revoke as broken, board note `changed`, smaller counteroffer, no re-agreement below the minimum; larger stock: the same promise reopened with the new numbers; lost state files: agreements adopted, one promise, no second offer; killed mid-toss: announces and completes |
| Chat limits, no speaking for another | "chat: lines are templates ...", "a teammate's chat line is never an act" | every template and every line of a conversation: ASCII, short, first person, teammate only addressed; budget (gap, hourly cap, no repeats) and a 40-round conversation never has two lines of one bot inside the gap; a teammate's "I accept" in chat changes nothing; the board refuses another writer's retract (`not-owner`) |
| Permissions, privacy | "private stays private", module tests | the board and the chat never show the size of the bag or what was not offered; tools, weapons, armor, buckets and food are never offered; `permission()` is always no |
| Chat and pilot wiring, free time | `negotiate.module.test.js` | opt-in only; five commands owner only; two pilot options; a whole trade where Walter's chat starts it on one bot and a real director with the autopilot busy then idle hands it over on the other |
| The profile's own commitments | "the profile's own commitments are respected" | `trade.keep`, `never` and `maxPerTrade` come from `profile.json` (a profile without the section is unchanged): asked 12 glass with 17 in the bag, keep 4 and cap 6, the offer is 6; a listed item is refused |
| The bed's switch | "the bed switches it on only for ..." | config key only with a board and the flag, `BOT_NEGOTIATE=1` only then, inherited variables stripped, `--negotiate` without `--board` refused |

## Limits (honest list)

* **Never run against a real server.** The toss hand-over, `api.canSee` with a teammate entity, `bot.players` name matching (the writer id must be inside the in-game name: `ozo` in `OzoOffline`), the director gate in a live loop and the board clock from `bot.time.age` are all assumed, not observed. `bedVersion` changes with `runner.js`; the smoke trial of a two-bot `--board --negotiate` segment still has to be done.
* **Nothing decides to want something yet.** Registering a *want* is done by Walter's chat, a test, or another module through `bot._negotiate.want`; no planner step does it, and no part of the autopilot calls it. The module answers requests by itself (policy: the default rules above, an optional `decide` hook), but starts none by itself. #464 (a shared build) is where needs will come from.
* **The hand-over does not walk.** Both bots must already stand within 4 blocks in sight of each other when the director is idle; otherwise the agreement waits until the reservation expires (renewed up to 10 times by the taker). A teammate that never comes ends in *released: the reservation ended before the hand-over*.
* **A toss is an item entity for a moment** (CLAUDE.md rule 4 forbids piles: it is one stack of the agreed size, picked up by the teammate standing there). `brain/acquired` counts self-drops, but whether the giver's own pickup logic could take the stack back before the teammate does was not tried.
* **The taker's receipt is a number on its own bag.** If it gathers the same item at the same time the baseline fools it once; it only confirms after it has seen a `gave`, which narrows that, and the dispute path covers the opposite mistake. It cannot tell who handed the items.
* **Promise text is one per (teammate, item, direction)** because the ledger's identity ignores numbers; the engine therefore allows one open agreement per (teammate, item, role). A reopened promise now takes the new text (the `promiseMake` change).
* **Hold expiry in ticks, promise `due` in milliseconds**: converted at 50 ms a tick when the promise is written, so a long server stall makes `due` approximate.
* **Trust is cooperative** (as in #462): a process that bypasses the module could append lines under the other's writer id; the chain detects accident, not a determined forger. The module itself only ever writes as its own writer.
* **The `trade.gave` fact lives 30 minutes, `trade.got` and `trade.dispute` about as long as the reservation (10 minutes, plus renewals)**; a confirmation that comes after the reservation ran out cannot be fulfilled on the board: the giver then closes its promise *kept* with that remark, and the board does not count the units.
* **Two players only were played end to end**; a third writer was exercised for the double-promise case (one extra fake agent), not for general multi-party negotiation. Counter-counteroffers (the taker countering a partial with a different quantity) are not implemented: it accepts at or above its minimum, or declines.
* **The pilot's quick voice and router are not touched.** Teammate chat is not routed to them; a trade line the bot says is not fed back to the fast tiers.

## Transferable lessons (also in `docs/guides/hands-off-loop-guide.md`)

* Negotiate through records that only their speaker can write, and let each side act only on the other's *records*, never on what the other is said to have said. Chat becomes a courtesy and a log, not a protocol.
* "Done" needs two witnesses who each look only at their own state: the one who gave saw its bag go down, the one who took saw its bag go up, and a third party (the board) only records the pair. A disagreement then has a place to live (a dispute record) instead of a silent overwrite.
* Tie a commitment to a ledger entry before it can be relied on, and release it when the entry cannot be written. A promise that exists only on the board is a rumour; a promise that exists only in memory is a wish.
* Offer from `bag − own commitments`, not from the bag. The counteroffer that carries the real number is what turns a refusal into a trade.
* When local state may be lost, make the shared record the source of truth and *adopt* from it; make every write idempotent by a name derived from what it is about (the hold id), so a retry after a crash is the same write.
