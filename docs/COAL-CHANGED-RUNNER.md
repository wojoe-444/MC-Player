# Coal changed-arm replacement timing

The diagnostic run exposed a gap between a committed board write and
the return of Ozo's fact call. Relative to the published trace row, Ozo
submitted at -219 ms and the runner replaced coal at -84 to -83 ms.
Journal visibility alone could therefore trigger a premature change.

## Runner contract

The changed arm uses the existing 500 ms polls inside the three-minute
segment. Each poll reads a snapshot and returns if evidence is missing.
There is no client handshake, extra sleep, clock adjustment or extension
of the field window. Neither a trip nor a fallback is forced.

The runner checks the current world's intact board for both greetings
and the expected Ozo lead. It matches the lead sequence and local ID to
a newline-terminated publication in Ozo's own trace after a current
submission. Both traces must identify the expected world and player.
An incomplete tail defers action, including a possible partial Smeo
sight. A visible target sight or a subsequent board reply closes the
opportunity. Missing evidence can consume the remaining polls without
producing a change.

The runner samples monotonic microseconds immediately before issuing
one conditional coal-to-copper command. That timestamp must strictly
follow publication. Success requires the setblock acknowledgment and
a separate positive copper block test within the segment. The end
timestamp includes the verification round trip. The command is never
retried, even if verification fails.

A sight can still occur between the last trace read and verification.
The unchanged judge compares the saved interval against the first
target sight, including a sight appended later. Equality at either
boundary misses the window. Other failures, including unauthorized
interactions, remain independent. This fix makes no new field claim.

## Synthetic verification

Run from the repository root with dependencies available.

```sh
node --test --test-concurrency=1 test/offline.coal-field.test.js test/offline.coal-field-audit.test.js test/coal-field-click-origin.test.js
```

The replay uses a temporary real board, observer traces, an injected
runner clock and simulated command replies. It exercises the -84 ms
poll, strict timing boundaries, partial and missing records, wrong
identity or sequence, expiry, earlier sight, reentry and unsuccessful
commands. The four-arm synthetic exercise also passes the monitor's
actual change records to the judge. No Minecraft server is involved.
