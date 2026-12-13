# Ozo's optional coal recheck

Enable BOT_TEACH_COAL=1 and BOT_TEACH_COAL_FEEDBACK=1 on Ozo **before sharing** and again after restart. Leave Smeo on ordinary [board teaching](BOARD-TEACHING.md). The feedback switch defaults off. The standard four-arm coal experiment strips inherited feedback settings to preserve its original conditions. A lead published without the private snapshot cannot be upgraded later.

Ozo still needs the share policy, six spare fuel, daylight outside leisure, a quiet idle opportunity, healthy and willing autopilot, and a safe public location. The ordinary scheduler, cancellation checkpoint and dispatch-time policy checks apply. Ozo waits until already within six blocks by eye, with no active navigation or digging mode. The check is synchronous once admitted. It cannot interrupt an observation halfway through. There is no approach, digging, new permission, chat or further board write.

## What counts

* After a fresh successful share, Ozo saves coal-publication.json in private state. It binds the board world, header creation string, writer, player, journal sequence, lead, expiry, dimension and coordinates to the local present coal sight's millisecond timestamp and observation count.
* Both facts must be open on teaching.coal with the ordinary IDs and corresponding writer-scoped operation keys. The single active Ozo lead lasts 6,000 ticks. Smeo's standard 72,000-tick reply must follow it in journal order, refer to that lead and contain only lead and result. Only corrected qualifies. A future reply waits for local age to catch up. The lead deadline bounds the entire opportunity even if the reply remains open. Broken or ignored journal events veto the check.
* A changed sight timestamp or count, other source, changed block, depletion or missing cell vetoes the look. This conservatively includes observations between sharing and the reply. Memory uses local milliseconds and the board uses world ticks. Neither orders events on the other clock. Equal board ticks are ordered by journal sequence. The reply dates publication, possibly a retry, and carries no timestamp for Smeo's actual look. Identical restored snapshots cannot reveal intervening observations.
* The offline account must be OzoOffline and the resolved memory player ozo or ozooffline, case normalized. The ordinary profile check still applies. Smeo is the board writer identity. The board cannot authenticate the human, process, account or actual sight behind a writer key. An exact imitation by someone with that writer's access is indistinguishable. Header creation time is not a unique board ID. Cloning or rolling back private files and the journal can reproduce identities or undo receipts.
* Ozo exclusively creates coal-feedback-<snapshot hash>.json before looking, recording the publication and reply sequence and tick. Failure to claim skips the look. A crash after claiming, failed save, darkness, obstruction or unloaded block spends the opportunity. Private state, memory and the journal have no joint transaction. Use separate private state per player and campaign.

## Synthetic restart evidence

Run from the repository root in PowerShell.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/board.feedback.test.js
```

The test copies one Ozo publication and saved memory into isolated branches. Smeo uses its own directory. Each turn starts a new process with the real board, scheduler and world memory. The newer-sight control adds one direct observation after loading the copy. The private-place control adds a vault. Terrain, visibility, inventory, movement and time are synthetic and the periodic observer is off.

| Restart condition | Ozo decision | Saved target |
| --- | --- | --- |
| Corrected, visible copper | One IDLE look | Copper by direct sight, no repeat after restart |
| Copper already seen directly | No feedback look | Copper retained, no feedback receipt |
| Corrected, visible air | One IDLE look | Depleted by sight |
| Corrected, coal still visible | One IDLE look | Coal confirmed locally |
| Corrected, wall, dark, unloaded or chest | One attempt, no retry | Original coal unchanged |
| No reply, disabled, confirmed, wrong reference, extra field or wrong operation | No look | Original coal unchanged |
| Expired, retracted, future reply or mismatched private snapshot | No look | Original coal unchanged |
| Newer local coal sight | No feedback look | Newer direct sight retained |
| Expiry at dispatch | Task starts, no look or receipt | Original coal unchanged |

The continuous case goes from autopilot (45) to board.teaching (1) and back to autopilot (45). A competing job or recent chat prevents the offer. These results establish a decision and memory difference under controlled conditions. They do not measure field frequency, pathfinding, mining or survival outcomes.
