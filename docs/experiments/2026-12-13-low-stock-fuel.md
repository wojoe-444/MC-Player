# From twelve logs to the iron picker's first turn

Offline comparison with #708 (aba1d8a), 2026-12-13. Run the [fixture](../../test/review-torch-wood-reserve.test.js) with the repository dependencies available.

    node --test --test-concurrency=1 test/review-torch-wood-reserve.test.js

The production picker and step runner keep their order among tool-kit, torches, wood-stock and iron. The fixture supplies food, cobblestone, a table, a furnace in reach, stone axe and sword. Defaults are 12 oak logs, eight sticks, two stone picks, no ladders and no torches. Tool-kit spends seven sticks on ladders. The first successful torch batch now gives 12 torches, enough for iron eligibility. The picker can still choose more work before iron because torches target 24 and wood-stock targets 48 wood units.

| Starting variation | Harvest calls before iron, #708 → candidate | Torches at iron, #708 → candidate |
| --- | --- | --- |
| Four logs per harvest | 3 → 2 | 28 → 24 |
| Eight oak and four birch | 3 → 2 | 28 → 24 |
| One oak plank already held | 3 → 2 | 28 → 24 |
| Ladders already held | 3 → 2 | 24 → 24 |
| Ladders held, no sticks | 3 → 2 | 28 → 24 |
| Ladders held, both picks missing | 4 → 2 | 32 → 24 |
| Missing sticks, picks or both, no ladders | 3 → 3 | 24 → 24 |
| Sixteen logs per harvest | 1 → 1 | 28 → 36 |
| Empty harvest | 1 then blocked → 1 then iron | 4 when blocked → 12 |

With ladders and picks held, both versions end with 24 torches after four-log harvests. The candidate uses two furnace batches instead of three and ends with 13 logs instead of 12. Without ladders or sticks, tool crafting can take the bag below 12 logs before torches run. The initial refill still matters. An empty farm still incurs one failed wood-stock cooldown. The fixture stops at iron selection or the first blocked decision, so it establishes no repeated cooldown or elapsed time savings.

The fixture uses production recipe data, craft and smelt skills, contracts and eligibility checks. Synthetic inventory changes model recipe deltas, a cold furnace returning spare fuel and fixed farm yields. It clears the one-second cooldown after successes and keeps failure cooldowns. No walking, server timing, real harvest, unrelated picker work or excavation is measured.

One log supplies four planks. When sticks are short, two planks make four sticks before the furnace can load spare fuel. The remaining two smelt three logs. A failed plank craft falls back to the measured inventory. An interrupted craft can leave eleven logs and four planks, already enough to suppress wood-stock. The torch step can resume from that inventory outside project work. A failed stick craft cannot recursively convert other species. The existing eight-log budget and furnace recheck still apply.

After stick crafting, eleven logs, two usable fuel planks and at least three sticks also allow the bot to resume. The offline regression produced twelve torches and retained eight logs from that inventory.
