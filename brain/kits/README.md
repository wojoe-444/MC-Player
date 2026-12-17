# brain/kits: expedition kits and lost-kit replacement (CIV-23, #738)

Opt-in. Nothing runs until Walter names a kit chest and a loadout and says start, or reports a lost kit. The kit is drawn only from the
warehouse chests named with `warehouse chest X Y Z` (that naming is the permission to take), above the warehouse's protected reserve.

```
kit chest 14 64 -3     the chest the expedition kit is packed into (the bot only ever adds to it, never takes from it)
kit preset             16 bread, 1 iron_pickaxe, 32 torch, 64 cobblestone (food, tools, light, blocks)
kit add torch 64       add or change a line; "kit drop ITEM" removes it, "kit clear" empties the loadout
kit start              pack the kit now (the readiness clock starts)
kit lost               the kit was lost on an expedition: replace it (the readiness clock starts)
kit retry              lift a block after restocking the warehouse
kit status | kit stop
```

One provisioning: read the kit chest (anything already there counts, so nothing is fetched twice), then run the warehouse restock loop
(`brain/warehouse/restock.js`) with one request per loadout line, in passes of at most one 64-item trip per line, until the kit is stocked or a pass
delivers nothing. Then read the kit chest again: **only that read decides whether the kit is ready**. The time to readiness runs from Walter's
request to that read and includes queueing, walking and any failed tries in between.

## Reserves and cargo

- **Warehouse reserve and other consumers.** Reservations go through the shared warehouse book (`bot-shared/warehouse-book.json`). `warehouse keep ITEM N`
  holds for kits too, and so does every other consumer's reservation. Kit reservations are named `kit:ITEM`; a kit restart releases only those, and the
  warehouse job releases only its own. Another job that packs through `runKit` passes its own `holdPrefix` (the End expedition kit of
  `brain/endprep` uses `end:`), so neither job releases the other's holds.
- **The bot's own bag.** Whatever the bag holds of a kit item when the run starts (minus what it already carries for the kit) is the bot's own: its food
  stack, its restart charcoal. It is never delivered or returned as warehouse stock. If the bot eats carried food on the way, the shortfall is booked
  as lost and fetched again, not made up from its own food.
- **Irreplaceable cargo** (shulker boxes, elytra, totems, netherite, enchanted golden apples, dragon items, nether stars, beacons, tridents, smithing
  templates, enchanted books, ...) is never a kit line: a kit must be replaceable when it is lost. The kit chest is never taken from, so cargo stored
  there stays.

## Stops

- A pass that delivers nothing ends the run. Two provisionings in a row that deliver nothing and leave the kit short **block** the kit; `kit start` and
  `kit lost` then answer with the reason and queue nothing until `kit retry` or a changed kit or kit chest.
- `kit stop` cancels the job, closes the open request and releases this bot's held kit reservations. Items already carried are delivered or returned at
  the next start. A restart resumes a run that was going.

## What is proven

- **Fixture assumptions** (not evidence): a chest slot holds 64 of anything in the pure tests (tools too); a fetch moves items from chest to bag and a store
  the other way; a loss is simulated by emptying the kit chest between runs; the clock is a fake that moves a fixed step per action; a damaged tool counts
  as a tool (durability is not read); the bag does not fill.
- **Executable evidence**: `test/kits.test.js`, offline and serial. A kit is packed above a bread and torch reserve, verified in the chest, lost (only 5 torches
  come back) and replaced with only the gap fetched; readiness is measured for both. A short warehouse blocks after two empty tries, and readiness after the
  retry counts every try. Own bread and restart charcoal stay in the bag even when carried bread is eaten. Another consumer's reservation is never packed.
  A kit restart and a warehouse restart each release only their own holds. An interrupted run delivers what it carries before fetching more. Irreplaceable
  items are refused. Not-configured stops walk nowhere. The module is driven by chat over the real `S.fetch` and `S.store` skills (both contract-checked),
  through a loss, a replacement and a block, and loads through `brain/index.js` with no routine. Disabling the bag rule, the failure stop or the hold
  ownership each fails a test.
- **Real pathfinder and physics** (`test/settlement.chamber-physics.test.js`, scenarios 1 and 2): `runKit` over the real `makeIo`, body skills and
  book in the ladder lab (real `mineflayer-pathfinder` with digging off, real `prismarine-physics`, virtual time). Warehouse chests in two bays
  (a wall with one doorway, a pillar) and the kit chest beyond a 1-wide corridor; chest opens refused beyond 4.5 blocks or without a clear ray,
  real stack sizes (a pickaxe per slot). The preset loadout is packed above every reserve, read back, lost (the chest emptied) and replaced; the
  bag's own bread, stone pickaxe and charcoal never move; every item is accounted for. When the corridor is walled while the bot carries 32
  torches, it digs nothing, returns them to their chest (hold closed as returned) and packs the kit on the next start once the corridor reopens.
  No production bug turned up in `brain/kits` or `makeIo` here.
- **Remaining certification**: never run on a server. Needs a played run that packs a kit from observed (not supplied) warehouse stock, a real remote loss
  (the human dies with the kit), a replacement with its measured readiness, and real chest reads and walking.
