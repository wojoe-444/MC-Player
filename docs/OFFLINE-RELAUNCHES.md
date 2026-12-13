# Offline relaunch evidence

After supervisor startup, the offline runner records `relaunches[agentId]` in
the segment result and shows it in the campaign summary. Each segment starts
fresh. Earlier results and failures before supervisor setup can lack this field.

| Field | What it counts |
| --- | --- |
| `childStarts`, `childExits` | Recorded starts of join.js and exits that scheduled a retry |
| `automaticChildRestarts` | Child starts after an exit within the same run.js lifetime |
| `supervisorRestarts` | Actual unrequested run.js replacements, excluding a final gave-up event |
| `plannedRestarts` | Completed supervisor replacements requested by the settlement or project scenario |
| `otherRequestedRestarts` | Other completed requests, including manual campaign restarts |
| `unrequestedRestarts` | Automatic child restarts plus unrequested supervisor replacements |

Use the last field once per player. Adding legacy counters, server joins,
board hellos or exit notices would duplicate evidence. Existing `restarts`
tracks supervisor retries and can include budget exhaustion. Existing
`requestedRestarts` includes both kinds of requests. Scoring is unchanged.

The runner records the byte position in each player's join.log before each
supervisor launch and reads the full log after shutdown, before cleanup.
Each range needs an initial start and alternating exit and start records.
A final exit can be left waiting for retry. Missing ranges, unreadable logs,
unrecognized supervisor records or inconsistent sequences yield `null` for
child counts and the combined unrequested count. Supervisor events remain
available independently.

This assumes append-only logs with the current run.js markers. Whole missing
exit/start pairs can escape detection. A start does not prove successful login,
identify a disconnect cause or establish continuity. Retained tails may omit
early events and older runs lack byte boundaries.

For the [465 resume](SETTLEMENT-465-RESUME.md), a read-only check using the
saved lifecycle and tails with Ozo's replacement boundary reconstructed at
00:34:05.967 UTC yielded 11 and 9 automatic relaunches, zero unrequested
supervisor replacements and one planned Ozo restart. No result was rewritten.
