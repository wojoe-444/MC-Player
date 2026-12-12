# Two-player coal survey

This experiment runs once per fresh, two-writer tick board. It is off by default. The existing board door installs the separate teaching client only with BOT_TEACH_COAL=1. The client uses its own player's world memory, inventory, private choices and navigator. No planning service or negotiation is required.

## Consent and decision

Each player needs a private brain/state/teaching.json in its own test folder. Example for Ozo in a disposable world, with an independently reviewed public area around the origin:

```json
{
  "world": "campaign:teaching:1",
  "writer": "ozo",
  "choice": "share",
  "publicCentre": { "x": 0, "y": 64, "z": 0 },
  "radius": 20
}
```

For Smeo use writer smeo and choice follow. Use the actual board world in both files. The centre describes the public area, never an ore hint. Each player applies its own boundary (maximum radius 32). Removing the file or choosing decline vetoes action, including a pending report. Consent cannot erase an already published journal entry.

* Ozo needs at least six coal or charcoal and a nearby coal_ore cell learned by sight. Ozo checks the block again from the current eye before publishing. Only the block type, dimension and integer block position go into ozo/coal-sighting on topic teaching.coal. Its lifetime is 6,000 world ticks.
* Smeo needs a pickaxe, zero coal and charcoal, no known available coal site and no local record at that cell. Conflicting active leads, expiry, withdrawal, malformed data and local depletion veto the trip. The lead supplies a direction only. A single 15-second GoalNear walk through nav.goto disables escalation and ladder fallback. There is no mining, transfer, reservation or permission change.
* The client checks proximity, the current ray and loaded block. World memory independently checks light and sight. A visible replacement or air supports corrected. Air at a previously unknown cell creates no fictitious ore record. A successful coal observation supports confirmed. Both replies contain only the lead ID and verdict. Ozo can read smeo/coal-check through the board without changing Ozo's own map.
* The private coal-check.json records the outcome before the board write. A restart can retry a verified report while the lead is open and consent still holds. An unreachable or obscured target ends this attempt privately. Failed writes to private storage or a crash between the memory save and receipt rename can lose feedback. This is not an atomic transaction across stores.

The scheduler runs this outdoor routine at priority IDLE in quiet gaps with autonomous play enabled. It checks health, hunger, combat, sleep, danger, coal holds and daylight, reserving the entire 2,000–9,000 free-time window plus margins. The normal continuous autopilot can occupy every gap. The experiment never suspends it. The approved area, work zone, no-dig rules, known hazards and privacy buffers apply independently. Known containers and private places exclude nearby targets within 16 horizontal blocks. The public area must be genuinely public, including possible approaches. The client cannot detect undisclosed property or guarantee every path node stays inside a boundary. It checks current position during navigation.

## Offline evidence

From the repository root in PowerShell:

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/board.teaching.test.js test/board.test.js test/board.module.test.js
```

The paired test starts a fresh Node process per turn with a private world-memory store, the production board registration and a real scheduler. Each process receives only its own directory and the shared journal. The test supplies a past observation through the memory intake. Minecraft inventory, terrain, rays, navigation outcome, time and autopilot state are fixtures. The observer timer is off. Tests check the goal, pre-walk ignorance, post-walk local evidence, preemption, refusals, missing or conflicting information, privacy, failed movement and restarts. They do not establish Minecraft pathfinding or prove an idle window will occur.

## Later isolated Minecraft protocol

1. Use a disposable offline two-client campaign and fresh tick board with only ozo and smeo. Use separate profile, memory and state folders, no live saves, model planners, external services or credentials. Use a reviewed fixture with normal survival routines and genuine idle gaps such as the existing settlement fixture. Keep its jobs and leisure intact. Confirm the board world, writers, observer and navigator are active. Supply the opt-in environment separately to each test client and the private policies above. No runner flag is added.
2. Choose a public, lit, walkable area away from property. Arrange a visible exposed coal block near Ozo and an opaque corner between Smeo and the ore. Record ground truth separately. Give neither client target coordinates or a seeded map. Provide Ozo spare fuel and Smeo a pickaxe without fuel. Check that Smeo's observer has no coal site. Wait for Ozo's ordinary observation and an idle work window. If jobs never yield, record that as inconclusive.
3. Capture each client's scheduler history, board sequence and private memory before publication, before movement and after arrival. Check that the sighting predates Smeo's goal and the first local sight precedes the reply. The ordinary observer may see coal during the approach. Confirm unchanged ownership, no digging and one reply. Restart both clients with the same folders and clock continuity. Verify the map survives without a second trip or report.
4. Repeat from independent clean copies. Withhold consent on either side, remove the lead, supply fuel, protect the site, obstruct all routes, cover the block, or let the lead expire. Expect no unsupported report. In another copy remove the ore after publication while leaving the cell visible. Expect corrected. Interrupt a walk with a survival task and verify immediate yielding. Repeat during free time and with a queued job. Compare against a flag-off run for ordinary exploration.
5. Keep the evidence local. Discard only the disposable copies after review. No Minecraft run was performed as part of the offline tests.
