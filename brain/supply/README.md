# brain/supply: a trade order for utility equipment (CIV-30, #740)

Opt-in. Nothing runs until Walter sets an order, a price limit and a budget, and says start. The bot keeps a number of one equipment item
(a pickaxe, an axe, shears, a shield, a bow...) in an order chest by buying it from villagers. It pays with emeralds from the warehouse
chests named with `warehouse chest X Y Z`, above the warehouse's protected reserve (`warehouse keep emerald N`). Opted in, it earns missing
emeralds by selling the warehouse's spare carrots to a farmer first (see Crop sales).

```
trade order chest 8 64 4     the chest the equipment is kept in (the bot only ever adds to it)
trade order iron_pickaxe 2   keep 2 iron pickaxes there (tools, weapons, armour, shears, bow, crossbow, shield, fishing rod, ... only)
trade order price 8          the most it may pay for one, in emeralds
trade order budget 20        the most one order may spend, across all its tries
trade order earn carrot 24   when the warehouse is short of emeralds, sell its spare carrots, at most 24 for one emerald (opt-in)
trade order earn off         never sell crops for an order
trade order start            run the order now (the readiness clock starts)
trade order retry            lift a block, after Walter fixes the cause
trade order status | trade order stop
```

Only Walter (`ownerName`) may set, start or retry an order: it spends the settlement's emeralds. Anyone may ask its status or stop it.

## One run

1. Deliver any goods bought by an interrupted run that the bag still carries.
2. Read the order chest. The demand is the level minus what it holds. A full chest ends the run here: nothing is bought.
3. Visit the villagers known to sell the item (from `brain/villagers`), in line of sight, and read their **current** offers. No emerald
   leaves the warehouse before an offer has been seen.
4. Plan: cheapest offers first, within the demand, each offer's uses left, the price limit and the budget left.
5. Reserve and take the planned emeralds from the warehouse through the shared book. Emeralds still carried from an interrupted run are
   used first. If too few are free and crop sales are on, sell crops first (below), then take again.
6. Trade. Before each trade window trades, the bag's emeralds and items are saved as a pending trade. Afterwards, what left the bag counts as
   paid and what arrived counts as bought. The ledger, the book and the order's spend are each booked exactly once.
7. Put the goods in the order chest. The chest is read back to measure the delivery.
8. Return unspent emeralds to the chest they came from. Then read the order chest again: **only that read makes the order "stocked"**.

## No double spending

- A trade is booked from a pending record saved before the trade. A crash between the trade and its booking is booked at the next start, once.
- Goods bought but not yet delivered count toward the demand and are delivered before anything new is bought.
- Payment comes only from emeralds carried for the order, never from the bot's own emeralds. The bot's own items (its own pickaxe, its
  own emeralds) are recorded at the start and survive interruptions. They are never delivered, returned or spent. Carried goods missing
  from the bag are booked as lost.
- The budget counts every emerald paid since the order was requested, across tries.
- Reservations are named `trade:ITEM`. A trade-order restart releases only those, and the warehouse job keeps them.

## Crop sales (opt-in)

`trade order earn carrot N` lets an order earn the emeralds it lacks from the settlement's own harvest. Off by default. Only Walter may set it.
The phrase is "earn", not "sell": the villager module's `sell carrots` sells the bag and is matched first by the router.

- **When**: only after an equipment offer has been observed and planned, and only for the emeralds still missing: the plan's cost, plus what
  the warehouse's emerald reserve (`warehouse keep emerald N`) lacks, because earned emeralds fill that reserve first.
- **What**: only carrots in the named warehouse chests above `warehouse keep carrot N`. An order refuses to start without that reserve.
  Carrots are reserved as `trade:sell:carrot` in the shared book. A reservation too small for one trade is released before anything is taken.
  The bot's own carrots (its food) are recorded at the start like its own emeralds and are never sold.
- **Price cap**: N is the most carrots given for one emerald. The cheapest buyers go first. A farmer that asks more (demand raises it) is
  refused before any carrot leaves the chest.
- **Booking**: each sale is bracketed by a pending record (carrots and emeralds in the bag) saved before the window trades, and booked once:
  the ledger, the book (the carrot holds settle as delivered), the order's `sold`/`earned` and the villager ledger. A crash inside the
  window is booked at the next start, and the carried carrots are sold before new ones are taken.
- **Proceeds**: earned emeralds go into the first warehouse chest with room. The chest read back measures the deposit, and the normal
  withdrawal then pays for the equipment. Earned emeralds still in the bag after a stop are deposited first at the next start. Earned
  emeralds that are missing from the bag are booked as lost.
- **Stops**: a farmer with no trades left is a wait for its restock, like a sold-out seller. A buyer over the cap, no buyer, or no carrots
  above the reserve count toward the two-run block. Unsold carrots go back to the chest they came from.
- **Cancellation**: `trade order stop` releases the `trade:sell:` holds with the others. Carried carrots and earned emeralds go back or in
  at the next start.

Potato, wheat and beetroot use the same code path but are untested.

## Stops

- **Sold out**: every offer in the price limit has used up its trades. The order waits for the villager to restock at its workstation.
  Nothing is taken, and this does not count as a failure.
- **Over budget**: the budget left cannot pay for one more item. The order waits for Walter to raise it; this is not a failure either.
- **Over the price limit**, **no seller**, **no emeralds above the reserve**, **unreachable chest**: two runs in a row that buy and deliver
  nothing block the order until `trade order retry` or a changed order.
- `trade order stop` cancels the job, closes the open order and releases held reservations. Carried emeralds and goods go back or on at the next start.

## Declared dependencies

The order observes these and never builds them: a villager that sells the item (seen with `find villagers`, a profession, a workstation
to restock at), emeralds in the named warehouse chests, and the warehouse book. It uses the villager trader for walking, line of sight and
the trade window, and the warehouse loop for withdrawals, deliveries and returns.

## What is proven

- **Fixture assumptions** (not evidence): a chest slot holds 64 of anything in the pure tests; a fetch moves items from chest to bag and a
  store the other way. A villager trade takes the price from the bag and gives the item at once. A restock is the fixture resetting a trade's
  uses (demand raising its price is set by hand). Villager emeralds and stock are supplied, not earned. The bag does not fill.
- **Executable evidence**: `test/supply.test.js`, offline and serial. An order of 2 iron pickaxes is bought and verified. Demand then empties
  the chest. The second order waits while the toolsmith is sold out and takes nothing. After the restock it buys at the raised price, and
  ledger, villager receipts, warehouse loss and book all agree (36 emeralds). Also covered: interruption after the trade (with and without
  a lost item), a crash inside the window booked once at the next start, the reserve, another consumer's hold and the bot's own emeralds,
  price limit and failure block, budget wait, hold ownership against the warehouse and kit jobs, refused items, and not-configured stops.
  The module is driven by chat over the real `S.fetch` and `S.store` skills and the real villager trader (line of sight, trade window) with
  a mock toolsmith: an owner check, two orders, a sold-out wait, an over-price stop and a raised limit. It loads through `brain/index.js` with
  no routine. Mutation checks: skipping the start-of-run booking, spending the bag instead of the carried emeralds, ignoring carried emeralds,
  counting the budget per run, releasing every hold, counting sold-out as a failure, or not keeping the own-items baseline each fails a test.
- **Executable evidence, crop sales**: `test/supply-sales.test.js`, offline and serial. With no emerald seeded anywhere (warehouse empty, bag
  empty), carrot sales above a 64-carrot reserve fund a 2-pickaxe order. After demand and the farm's harvest, the second order waits while
  the farmer is sold out (its 2 earned emeralds wait in the warehouse). It then buys after the restock at a raised carrot price. 592 carrots
  were sold for 26 emeralds; 24 were paid and 2 remain as the emerald reserve. Ledger, farmer, warehouse and book agree. Also covered: a
  buyer over the carrots-per-emerald cap, carrots at the reserve, a missing carrot reserve and sales switched off each stop before a carrot
  leaves. Also covered: an interruption after the sale (with and without a lost emerald) and a crash inside the farmer's window, each booked
  once. The module is driven by chat over the real skills and villager trader, with a mock farmer and toolsmith: two orders funded only by
  carrots, the owner check, and the phrase routed through `brain/index.js` ahead of the villagers' `sell carrots`. Mutation checks: skipping
  the start-of-run sale booking, selling the bot's own carrots, counting earned emeralds as its own, skipping the early deposit, ignoring the
  emerald reserve gap, the price cap, the carrot reserve or the minimum withdrawal, or counting a sold-out farmer as a failure each fails a test.
- **Remaining certification**: never run on a server. It needs a played run with a real villager, with offers read from a real trade window
  (`villager_data` and offer shapes on 1.21.6). It also needs a real restock at a workstation and the price change real demand causes,
  crop sales played against a real farmer with carrots the farm grew (offline the harvest is put in the chest by hand), and tool durability
  (a worn pickaxe in the chest counts today).
