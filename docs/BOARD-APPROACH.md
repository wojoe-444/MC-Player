# One optional step out of cover

This offline extension to [the standstill recheck](BOARD-FEEDBACK.md) defaults off. It can change one decision when Ozo still has the original coal sight, Smeo has disputed it, and a wall prevents ordinary observation. The correction supplies no replacement block.

## Consent and scope

Use the offline campaign identity OzoOffline with matching BENCH_NAME and BOT_WORLD_ID. Enable BOT_TEACH_COAL=1, BOT_TEACH_COAL_FEEDBACK=1 and BOT_TEACH_COAL_APPROACH=1 before Ozo shares and again on restart. Ozo's existing private teaching.json share policy must also contain the boolean field `"approach": true` at publication and throughout movement. Smeo needs no change. Keep private state separate per player and campaign.

The ordinary feedback path still handles a visible target. With the extension disabled, a hidden standstill attempt still spends the opportunity as before. With the extension active, a hidden target without permission or a safe route gets no offer. Idle admission may be reconsidered until the lead expires. Both modes share the same exclusive receipt. Neither can retry a claimed check, even after failure or restart.

## Why only one step

A general navigation goal can replan or trigger recovery outside the approved cells. Instead, Ozo records the public cell underfoot at a successful direct publication in coal-vantage.json, bound by a digest to the private snapshot. Ozo must later be standing still near the centre of a cardinal neighbour at the same height, already facing the saved cell. There is no search for other viewpoints or simulated look from a remote eye.

Both cells need loaded stone, dirt or grass block underfoot and two air blocks above. The survey rejects protected or established ground, known hazards, nearby entities including drops, other active movement, effects and competing work. It takes a low-priority body lease and presses only forward for at most seven physics ticks, with a 750 ms watchdog. There is no turning, jumping, ladder use, pathfinder, pickup action, digging, placing or recovery. It releases its own control on cancellation and leaves replacement owners alone.

Before dispatch, on each physics tick and before the final look, Ozo checks the claim, saved vantage, open facts, original observation, permissions, exclusions, movement ownership, scheduler, time and survival conditions. A new sight wins immediately. Only an arrived bot with a valid local ray and accepted, saved world-memory observation can record direct success. Nothing is posted back.

## Reading the evidence

The private coal-feedback-&lt;hash&gt;.json receipt records attempted and the route before input. Its .jsonl companion records dispatched only after forward reads back as pressed. This proves control input, not distance travelled. An intervening-observation entry records a changed local cell with its source, timestamp and count. It cannot identify which observer wrote it. A direct-sight entry names the block accepted by the final explicit look. Stopped or unverified means no direct success. A crash or failed write can leave incomplete evidence. Restoring or deleting private state can undo the receipt.

Run the serial synthetic test from the repository root.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/board.approach.test.js
~~~

Each restart uses a fresh process with the real scheduler, reflex registry, board, memory, observer and Prismarine ray traversal. The observer uses its normal timers and takes its first scheduled sample before idle admission. The race controls also invoke its sample method explicitly. The fixture copies the same private publication, changes coal to copper and adds a wall. Only the branch with a standard corrected fact, consent and a safe step dispatches and directly verifies copper. Without a correction or permission Ozo stays put. An observer update during movement vetoes the final look. A longer wall leaves coal unchanged. Aborted and hidden attempts stay spent on another restart.

The peer fact is synthetic. Terrain, body motion, inventory and navigation status are fixtures. These checks establish a decision difference, not field frequency or server physics. Safety depends on ordinary walking physics, accurate local state and cooperative movement ownership. The client cannot prevent a server teleport, a new drop or a terrain change between ticks, or detect an unregistered writer pressing the same key. The offline identity checks are configuration checks, not authentication.
