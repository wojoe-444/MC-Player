# Upper corridor revisit evidence, 2026-12-12 UTC

**Field trial skipped.** No qualifying one-hour window opened during the two-hour wait. The candidate has no measured expedition yield. The 16-ingot goal remains unverified. The [previous nine deliveries and weighted flag total of 15](OFFLINE-IRON-6C41EB6-HOUR.md) belong to a different run.

## Frozen candidate and scheduling evidence

Local commit 3205b74e88d8f7df021abb19e89c3b27b5ee6d10 on 15268a0 includes the [frozen protocol and invocation](OFFLINE-IRON-REVISIT-PROTOCOL.md). Planned one fresh kept dev-01 iron-shaft-round-trip at scale 4 with missions, search, revisit and shadow retries. The bed lock was free at 18:13:20, under six minutes before the next two-hourly task.

| UTC observation | Bed availability |
| --- | --- |
| 18:19:25 | Scheduled owner PID 19140, created 18:19:01, held the offline bed lock. |
| 19:17:32 | Same verified owner. Less than 62 minutes until the next slot. |
| 19:41:18 | First observed release, leaving under 38 minutes before 20:19. |
| 20:19:13 | Scheduled owner PID 9468, created 20:19:01, held the lock. |
| 20:19:27 | Same verified owner at the two-hour cutoff measured from the first busy check. |

Checked the scheduler's last and next trigger, the lock's PID and purpose, and the owner's creation time and command ending in MC-Player/tools/offline/bed.js scheduled. No lock override, process termination, baseline launch, server start, paid calls, live data, deployment or held-out trials. The candidate never reached resource or client preflight. No trial ID, profile, samples, checkpoints at 15/30/45/60 minutes, branch or revisit counts, loaded returns, receipts per mission, later smelts, flags, deaths, pillars or regression comparison exist. Missing measurements cannot be counted as zero.

## Local verification

279 Node tests passed with no failures, cancellations or skips in 26.6 seconds. Reproduce from the frozen candidate in PowerShell.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$tests = Get-ChildItem test -File | Where-Object { $_.Name -match '(shaft|ladder|iron|autopilot.mission|offline.baseline|offline.bed|offline.agents).*\.test\.js$' } | ForEach-Object { $_.FullName }
node --test --test-concurrency=3 $tests
~~~

The real iron step in a synthetic shaft took one side step into new rock, returned with one new raw iron, rejected a smelt without inventory changes and credited one matching receipt. A dry probe walked 12 new cells and returned to the unchanged foot. Reload retained the spent attempt. A loaded interruption refused a broken return path and completed delivery after the test restored the floor, with no additional cuts. Swapped productive heights reversed the proposal. A shorter repeated prefix could outweigh a shorter climb. Stale observations, a stuck crossing, missing landing, lost footing, protection, ownership change, insufficient time and depleted tools prevented new cuts. Three Mineflayer physics tests exercised both ladder crossings with corridor navigation stubbed and cutting disabled. These tests establish specific decisions and transitions only. They cannot establish server timing, ore yield, mission completion or safety rates.
