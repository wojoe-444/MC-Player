# A usable spare in the last tool slot

The production picker and restock step ran three times against one persistent synthetic chest. Each preparation started in daylight after 16 simulated minutes, with six cobble, enough sticks, a table, food, ladders and light. The initial eight tools included an iron pick and a stone pick with two uses left. The chest held a one-use stone pick ahead of three fresh ones. Inventory updates arrived on close.

On 28853f0, the first withdrawal took the worn stone pick. That filled the nine-tool allowance. The picker ran tool-kit, which crafted a replacement, then selected iron. The next two restocks moved nothing because the worn pick remained in the bag. Both again required tool-kit.

With the change, when exactly one usable mining pick is carried, an ordinary pick withdrawal prefers a usable stack of that same type over a worn stack. Only those two queue positions swap. The existing slot-specific transfer handles the worn first match. The picker selected iron immediately after all three withdrawals. The one-use pick remained in storage.

| Three preparations | 28853f0 | Changed |
| --- | ---: | ---: |
| Restock runs | 3 | 3 |
| Restocks moving items | 1 | 3 |
| Tool-kit runs | 3 | 0 |
| Total preparation actions | 6 | 3 |
| Cobble and sticks spent crafting | 9 and 6 | 0 and 0 |
| Iron selections | 3 | 3 |

The replay executes selected preparation steps, including the baseline tool-kit. Craft inventory changes, movement, transfers and returns are simulated. Each iron selection ends the measurement for that round. The fixture removes the fresh stone pick and sets cobble back to six, leaving other supplies and chest contents in place. This measures preparation work only. It does not estimate travel time, mining yield or how often this chest arrangement occurs.

Run from the repository root in PowerShell. For baseline comparison use the same test with the parent plan.js. The action assertion reports the extra tool-kit steps.

```powershell
$env:NODE_PATH='C:/Users/walte/Downloads/MC-Player/node_modules'
$env:BOT_REGISTRY="$PWD/test/restock-pick.test.js/none"
node --test --test-concurrency=1 test/restock-pick.test.js
```
