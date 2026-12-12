# brain/negotiate: teammates trading through the shared board (issue #463)

Opt-in (`BOT_NEGOTIATE=1` and `bot._board`; the bed sets it for `campaign create ... --board --negotiate`). Inert otherwise. Full description, evidence and limits: [docs/NEGOTIATE.md](../../docs/NEGOTIATE.md); interface: [INTERFACE.md section 20](../INTERFACE.md).

| file | what |
|---|---|
| `engine.js` | `createNegotiator({ me, board, memory, bag, now, say, state, persist, cfg })`: the rules. A tick adopts, steps every agreement, checks stock against promises, answers requests (full or partial offer, or refusal), answers offers (accept or decline). Also want, ask, offerTo, cancel, handover(adapter). Pure of Minecraft. |
| `lines.js` | the only words it says (templates about its own acts) and the chat budget. |
| `handover.js` | the one world act: toss the agreed number at a teammate already within reach and in sight. Never walks, digs or places. |
| `index.js` | the module: `bot._negotiate`, the 2 s tick, chat commands (owner only), pilot options `trade-ask` and `trade-handover`, `negotiate.json` in the bot's state folder. |

Writes nothing but board records of its own writer, `negotiate.json`, and promises in its own experience memory. Reads its own bag and nothing of the teammate except the board.
Tests: `node --test test/negotiate.test.js test/negotiate.module.test.js` (fixtures: two agents, one real board, two real promise ledgers).
