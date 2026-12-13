# brain/charcoal: charcoal processing (CIV-12, #732)

Opt-in. Nothing runs until Walter sets three positions and says start.

```
charcoal logs 10 64 -3      the stocked log chest (naming it here is permission to take its logs)
charcoal output 12 64 -3    where the charcoal goes
charcoal furnace 11 64 -3   an existing furnace; the bot never places one
charcoal start 32           run until the output chest holds 32 charcoal (default 16)
charcoal status | charcoal stop
```

Each cycle: read the output chest (stop at the target or when it is full), check the fuel, take up to 8 logs, smelt them at the
furnace, store the cycle's net charcoal (made minus burnt) and keep 2 charcoal in the bag as restart fuel. The last batch is sized
to land on the target. Starter fuel above the reserve stays in the bag. It is not counted as output.

Stops: `target`, `output-full` (what does not fit stays in the bag), `no-fuel`, `no-logs`, `no-furnace`, `fetch-refused` (private
chest, or not allowed), `unreachable`, `bag-full`, `stalled` (two batches in a row made nothing), `max-cycles` (32 a run).
Logs taken for a batch that is no longer needed go back to the log chest. The bot's own logs are never smelted.

Built on `S.goto` (no digging, work zone kept), `S.fetch` (private chests refused), `S.smelt` and `S.store`; their skill contracts
check each step against the bag and the chest. `stop` and preemption keep the state in `brain/state/charcoal.json`.
`charcoal start` resumes from it.

Proven offline (`test/charcoal.test.js`, fixture world): two cycles store net charcoal, the restart fuel is kept and the run stops at
the target. Not yet proven on a server: real furnace timing, chest reads and walking (pending server certification).
