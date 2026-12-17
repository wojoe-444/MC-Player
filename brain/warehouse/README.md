# brain/warehouse: shared warehouse and demand-based restocking (CIV-13, #733)

Opt-in. Nothing runs until Walter names the warehouse chests, at least one request, and says start.

```
warehouse chest 10 64 -3     a warehouse chest (naming it here is permission to take from it); "warehouse forget X Y Z" removes it
warehouse keep bread 8       a protected reserve: no restock takes the warehouse below 8 bread
restock 12 64 -3 bread 16    keep 16 bread in the consumer chest at 12 64 -3; "restock drop 12 64 -3 bread" removes the request
warehouse start | warehouse status | warehouse stop
```

Each request: read the consumer chest (the demand is `level` minus what it holds, at most one trip of 64), read every warehouse chest
(the actual stock), reserve in the shared book, take each reservation, store in the consumer chest, and send back to its source chest
whatever the consumer chest did not take. Nothing stays in the bag and nothing is dropped. When multiple requests for distinct items share
the same consumer chest (such as an expedition kit loadout), `runRestock` batches them into one coordinated trip (`serveBatch`): one read of
the consumer chest (sharing its free slots across lines), one read per warehouse chest, per-item reservations bounded by the bag's free slots,
chest-by-chest fetching starting from the chest the bot already stands at, and one delivery visit (`deliverAll`) with every deposit verified by
chest readback (`giveBackAll` returns any undelivered lines grouped by source chest).

## The shared book

`bot-shared/warehouse-book.json` (`BOT_WAREHOUSE_BOOK` moves it). Every bot opens the same file. Each change is a read-modify-write
under the board's exclusive lock (`brain/board/store.js` `acquire`: a lock of a dead process is recovered, a live one is never broken).
File reads and atomic temp-file renames retry briefly on transient Windows `EPERM`/`EACCES`/`EBUSY` conflicts when another process has the
book open for an unlocked read.

- A **hold** is `held` (reserved, still in the chest), then `carried` (taken; the amount is the measured bag gain), then `closed` as
  delivered (the consumer chest read back), returned (the source chest read back), lost (no longer in the bag) or released.
- Every chest read is stamped with the book's sequence number before the chest is opened. Free stock is the read count, minus every
  `held` hold on that chest, minus every take recorded after the read, minus the protected reserve. A stale read can only reserve
  less, never the same items twice.
- A `held` hold expires after 10 minutes (a crashed bot). A restarted run releases its own held holds and re-reads.
- An unreadable book stops the run before anything is taken.

## Other jobs on the same book

The expedition kit job (`brain/kits`, CIV-23) draws on the same warehouse chests and book through `runRestock`. Its requests are named `kit:ITEM`, while End kits use `end:ITEM` and coordination uses `coord:`; each
job's restart releases only its own held reservations (`ownsHold`). The trade order job (`brain/supply`, CIV-30) takes emeralds from the same chests
and book to pay villagers; its requests are named `trade:ITEM`, and the warehouse job keeps those too. `put`, `spread` and `giveBack` are exported for it. `keepBag(item)` names the bot's own items of a kind (its food stack, restart fuel):
a delivery or a return never hands those over, and carried items the bag no longer holds above them are booked as lost.

## Stops and cancellation

`warehouse stop` cancels the job and releases this bot's held reservations at once; another bot's are never touched. Items already in
the bag stay recorded as carried, and the next start delivers or returns them before it plans anything new. A withdrawal or a store
interrupted mid-way is recorded from the bag, so the bot never gives its own items away later.

Built on the charcoal io (`brain/charcoal/index.js` `makeIo`) over `S.goto` (no digging; the work zone is checked for every chest,
even an adjacent one), `S.fetch` (private chests and reserved reset or junk chests are refused by its skill contract) and `S.store`.

## What is proven

- **Fixture assumptions** (not evidence): a chest slot holds 64; a fetch moves items from chest to bag and a store the other way;
  the bag does not fill unless a test says so; the book file is on a disk both bot processes share.
- **Executable evidence**: `test/warehouse.test.js`, offline and serial. Two consumers share 32 bread above a reserve of 8 (24
  delivered, 8 kept). Two bots with separate book handles: B plans while A holds a reservation, and B plans from a read taken
  before A's take. Each gets only what the other did not reserve or take. Also covered: a verified short withdrawal, a refused fetch,
  a full consumer chest (returned), cancellation and release, interruption after the withdrawal and during the delivery, lost items,
  expiry and pruning, and an unreadable book. Disabling either book rule fails the competing-consumer tests.
- **Executable evidence on physics**: `test/warehouse.chamber-physics.test.js`, offline and serial. The unchanged `runRestock` and
  charcoal io drive the production navigator, mineflayer-pathfinder and prismarine-physics through a 21 by 11 stone chamber whose
  pillar leaves one 3-wide gap. The bot walks through the gap three times (to read the consumer chest, to the warehouse chest 18 blocks
  away, back to deliver) and delivers 12 bread above
  a reserve of 8 (4 -> 16, warehouse 40 -> 28). A second run closes the gap while the bot carries the bread: the delivery walk finds
  no path and the bread goes back to its source chest, booked as returned. The chest model opens only within 4.5 blocks of the eye
  and with a clear ray, otherwise the window never opens. Nothing is dug or placed, every walk is non-escalating, and every tick's
  move is physics (under 0.35 blocks) or the pathfinder's own end-of-walk recentre (`fullStop`, at most 0.5 blocks per axis, at most
  one per walk). Narrowing the modelled reach or removing the give-back fails the tests.
- **Mocked in that lab**: the chest window (`openContainer`, withdraw, deposit, one tick each), the inventory, timers and the clock
  (virtual time), the bag's free slots (20), a single bot, stone and air only. No server, so no server movement checks or lag.
- **Remaining certification**: never run on a server. Needs a played run with two bots on observed (not supplied) warehouse stock,
  real chest windows, and a check that the lock holds across two real bot processes during real walks.
