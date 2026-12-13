# Settlement 465 resume field report, 2026-12-12 (Eastern)

**Failed.** Both players passed their individual checks and completed two batches. The unchanged judge returned `bot-failure` on one shared check, `world: one planned interruption only`. The server recorded 20 timeouts in addition to the requested restart. The CLI exited zero because it saved the checkpoint.

## Run and controls

I resumed only `settlement-465-93708cdd-b`, world `campaign:d30e565864b032ea:1`, from verified checkpoint 1. The proposal regenerated for that identity matched approval `j1fb13feb3e94b9261a76` and the [first segment](SETTLEMENT-465-FIELD.md). The scope was settlement-v1, Minecraft 1.21.6, legacy flat seed 7, survival, OzoOffline and SmeoOffline, board and negotiation enabled, two batches with canopy. No reset, restaging, override, manual stop or additional run. Recorded model cost was zero.

Both manifests pin bot commit `b44e1c39e145d9585de934f8f8185a9b17170693` and bot seed 465. Profiles, switches, dependencies and fixture match. The resume harness was `36ddf7b62b88ba5078aef87a15b6d02b6db2b62a`, bed version `ef4dd08288` after `1fa7854e14`. The bed now hashes the offline preload, which suppresses the viewer for archived clients at port zero. Manifest tracking also includes AUTOPILOT_WOOD_CHOICE. The settlement judge was unchanged. Other manifest differences were the time limit (300 to 8,700 seconds), resume source and resulting keys.

Normal preflight passed with the bed free. The runner took the lock and kept the game guard enabled. The server bound 127.0.0.1 on 25630 and 25631. Of 1,414 socket samples, 1,377 saw both listeners. A separate 992 samples checked child clients. Neither monitor observed an isolation breach. No viewer listener on 3007 or viewer startup or bind error in the join tails. Sampling cannot exclude short-lived sockets. After shutdown all three ports were clear, the lock was gone and status was ready.

Under `~/.mc-player-offline/runs/`, retain `settlement-v1-20261212-231247` and `settlement-v1-20261212-232907`. Segment 2 started at 23:29:07 UTC on Dec 12 and was recorded saved at 02:00:56 UTC on Dec 13. Stop reason was time, 8,716 measured seconds. The initial clock read 6,104 against 6,101 saved. Both bags, terrain, memories and board sequence 27 verified before play. Checkpoint 2 ended at game tick 176,546 and daylight tick 176,641. Campaign verification passed for both 1 and 2.

## What the players did

The negotiated split was Ozo supplier (bid 150) and Smeo baker (180). Both traveled to the site, had 2,138 samples each in segment 2, survived with zero deaths and ended at 20 health and 20 hunger. Both retained all 64 starter beef and two planks. Segment idle flags numbered 26 for Ozo (weight 58) and 17 for Smeo (35).

| Campaign evidence | Ozo | Smeo |
| --- | --- | --- |
| Personal craft | Four planks, four sticks | Four planks, one oak pressure plate |
| Leisure choices on days 0 through 7 | Rest on day 3, seven outings | Rest on days 2 and 5, six outings |
| Work | Barrel, six glass, three hoe uses, nine seed uses | One table, two loaves |
| Other final items | Hoe, 12 seeds, four sticks | Pressure plate, two bread |

Day 0 includes the original segment. The cumulative settlement traces show no recorded work intrusion during leisure. These choices do not prove uninterrupted leisure or travel on every outing. Smeo answered Ozo's iron request as unavailable. Ozo declined Smeo's garden hoe request and retained the tool. The saved private chest still held one ingot. No recorded trade dispute exercised contested delivery.

The 242-event journal includes 69 holds and 68 explicit releases. Ozo's unmatched hold at 120,709 expired at 121,109. No active hold remained and the site closed. Smeo's earlier table inventory confirmation failure at 1,548 cleared at 1,668. Ozo recorded an unconfirmed field result at 119,989 and interrupted work at 121,129. Subsequent cuts verified at 120,089 and 121,369. Neither blocked completion.

## Independent production checks

I compared board facts and player traces with the UUID statistics under checkpoint 2's `world/stats` and the judge's saved site and inventories. Ozo (d4f37012) mined and picked up six wheat and picked up 16 seeds. Five initial seeds plus 16 pickups less nine uses leaves the observed 12. All six cut receipts report mature crops. The field ended with three wheat plants on farmland, water, six glass blocks, the table and an empty barrel.

| Batch | Ozo deposited three wheat | Smeo withdrew three | Smeo crafted one bread |
| --- | ---: | ---: | ---: |
| 1, game tick | 81,749 | 81,929 | 82,029 |
| 2, game tick | 145,009 | 145,269 | 145,409 |

The barrel went from three wheat to zero each time. Server counts show four barrel opens by Ozo and two by Smeo (f339b161). Smeo crafted and retained two loaves. Neither player started with wheat or bread. Production succeeded with starter food intact, so this does not establish self-sufficiency.

## Why the run failed

The requested Ozo restart at 3,878.7 seconds changed supervisor PID 36476 to 49236. Ozo returned in 12.2 seconds with an identical bag. Smeo's supervisor stayed at PID 11888 with six position samples and a maximum gap of 3.1 seconds during the check. Ozo's new hello at tick 82,069 followed the first take and bake. This shows continuity across a supplier restart but cannot establish recovery with wheat still in transit.

| Segment 2 count | Ozo | Smeo |
| --- | ---: | ---: |
| Expected starts including planned restart | 2 | 1 |
| Board hellos after sequence 27 | 13 | 10 |
| Supervisor start lines | 13 | 10 |
| Server joins | 13 | 10 |
| Server timeouts and matching automatic restarts | 11 | 9 |

The result's zero ordinary restart counters for both players miss the child relaunches. The join tails independently show 11 and nine exit-and-restart lines. The server's remaining disconnects were Ozo at 19:34:05 Eastern for the requested restart and both players at 20:54:43 during shutdown. Timeouts began before the first deposit. The server logged 32 “Can't keep up” warnings, but the logs do not establish the cause of the timeouts. The extra clients exceeded the intervention budget even though work recovered.

## Independent wheat check

I ran `node tools/offline/lib/settlement-score.js` on the saved second segment with evaluator revision `d8934fb`. Both the original and stricter handoff checks passed. Ozo harvested and picked up six wheat and dropped none. Smeo harvested, picked up and dropped zero wheat, crafted two loaves and retained both. Neither player had wheat left. The board and barrel records above agree with these totals. Cumulative counts cannot identify individual items.

The SHA-256 of result.json was `682a3f39fa3f04b6c0f605f76a0d454c7741d5d8e14f7beaf62dade4acc5d873` before and after rescoring. The original failed verdict stands. The prescribed role split tests coordination. It cannot establish that the pair would negotiate different roles under changed circumstances.
