# Coal survey development field report

Two arms passed, one was inconclusive and one failed. The four runs used clean commit
`d8934fb675657ccdbd5cd6264b4d9b2a6d9ebf64` on `dev-01`, in the order below.
Each used one fresh three-minute segment under [the field protocol](COAL-FIELD.md).
There were no retries or changes between arms.

| Arm | UTC run suffix | Recorded seconds | Verdict | Evidence |
| --- | --- | ---: | --- | --- |
| enabled | 20261213-020629 | 180 | Pass (0) | Ozo published the lead. Smeo traveled, reported `confirmed` and saved coal ore in memory. The final block was coal ore. |
| disabled | 20261213-021116 | 183 | Pass (0) | Both daytime fallbacks occurred with teaching off. The journal contained only the two greetings. |
| decline | 20261213-021542 | 181 | Inconclusive (2) | Ozo published and Smeo sent no reply. Ozo timed out and rejoined, so the judge could not verify client continuity. |
| changed | 20261213-021957 | 181 | Fail (1) | The replacement succeeded. Smeo reported `corrected`, and both memory and final terrain showed copper ore. Two outgoing `window_click` packets during Smeo's `board.teaching` task violated the interaction check. |

## Interpretation

In both later arms the server logged an Ozo timeout, the supervisor restarted the
client and the journal recorded a second Ozo greeting. The campaign restart counter
was zero in both cases. Silence in decline cannot establish a verified refusal.
In changed, the interaction check took precedence over the continuity check.
The packet records establish that clicks occurred during the task. They do not
establish what initiated the clicks or whether inventory changed.

Each run ended on time and saved checkpoint 1. Polling accounts for small differences
in recorded duration. Both players had samples through the end of each run.
Each run recorded one Smeo idle flag. One segment per arm cannot establish a
success rate, causal effect or restart durability.

## Isolation and records

Preflight passed for each arm. The bed and campaign locks were held together,
live-world guards remained enabled and no live game was detected. Listener checks
showed game and RCON on `127.0.0.1` ports 25630 and 25631 with no client viewer
listener. After each run the observed processes exited, locks cleared and the
ports were available again. The bed was released after changed.

Run records remain local under `~/.mc-player-offline/runs/coal-field-<arm>-<suffix>/`.
Each `result.json` identifies the corresponding local campaign and checkpoint.

## Independent timing check

Reapplying the judge from eb67a60 to the four saved field records reproduced
all four verdicts. Using the clients' same-host monotonic timestamps, Smeo
started the enabled walk 2.24 seconds after Ozo published, arrived at 7.14
seconds and published confirmation at 7.16 seconds. The disabled and decline
records contain no survey navigation goal from Smeo.

In the changed trial the two inventory packets followed the navigation goal
by 187 and 320 milliseconds. Both preceded arrival by over two seconds.
That narrows the investigation to the start of the walk. It does not identify
the caller. Smeo published the correction 7.81 seconds after Ozo's lead.
