# Why ordinary home succeeded after iron preparation failed

Offline dev case at 387c632, 13 December 2026, UTC. Read-only comparison of the retained run's journal, skill trace, mission history, idle and narration logs, server samples and overlapping telemetry windows. Duplicate events counted once. No world replay. Coordinates below are game cells unless decimals are shown.

**The successful return changed the terrain.** Even the ordinary doorway walk failed before Reach escalated. The iron mission made three fresh walk-only attempts from the same cell. There is no evidence that a longer search, clearing a cache or changing the landing radius would have supplied the missing route.

## Attempts

Home was (3,64,3). Shelter started in (2,54,-5), gained two levels on its failed approach to (3,64,5), then failed at (4,64,2) and (2,64,5). Iron started in (2,56,-3). The rounded skill origin (3,56,-2) and floored journal cell describe the same location.

| UTC end | Action | Evidence |
| --- | --- | --- |
| 09:26:25.558 | Iron 1, 37 ms | Near (2.5,56,-2.3). noPath at .552. Checked goto 33 ms, horizontal distance 5 to 5, walked 0. |
| 09:27:07.990 | Iron 2, 34 ms | Same sampled position. noPath at .981 in telemetry. No individual goto receipt retained, so goal and options inferred from code. |
| 09:27:38.522 | Iron 3, 69 ms | (2.5,56,-2.5). noPath at .512. Checked goto 60 ms, horizontal distance 6 to 6, walked 0. |
| 09:27:38.982 | Ordinary home, first goto | Door exterior (6,64,5), 292 ms, distance 8 to 8, walked 0. |
| 09:27:52.272 | Same exterior, second goto | Reach logged escalation at 09:27:39.260 after no path, then arrival via plan. 13,288 ms, distance 8 to 1, horizontal displacement 8.1, Y +8. |
| 09:27:52.771 | Home completed | 14,082 ms overall. Goal switched to (3,64,3) after the exterior leg. |

Between attempts two and three a stone dig and crafting table placement occurred at (3,56,-3). The start cell persisted but the world was not identical.

### What moved

Home emitted noPath at 09:27:38.691, 38.979 and 39.041. These are path updates across two outer calls. The skills wrapper permits a same-height midpoint and retry here. Internal goals for each update were not recorded.

Sampled feet moved north to (2,56,-4), jumped up to Y59 there, crossed along X2 through Z -3 to 0, climbed via (2,60,1), (2,61,2), (2,63,3) and (2,64,4), then traversed (2,64,5), (3,64,5), (4,64,4), (5,64,4) and (6,64,4). The oak door at (5,64,4) opened at 09:27:51.644. Samples omit intermediate ticks and airborne heights.

From 09:27:40.023 to 47.367 telemetry recorded these operations in order, all at X2. P denotes dirt placement, S a stone dig start and D a dirt dig start. Pairs are (Y,Z).

~~~text
P(55,-4) S(58,-4) S(59,-4) P(57,-4) P(58,-4)
S(59,-3) P(58,-3) D(60,-2) P(58,-2) P(58,-1)
~~~

Checked inventory changed by -4 dirt and +3 cobblestone. Dig starts and placement events are not an inventory ledger. The evidence identifies a modified route, without proving any particular edit was indispensable or excluding a different walkable path.

## Permissions, time and accounting

- In brain/autopilot/expedition.js, local empty preparation below Y63 within 12 uses GoalNear(3,64,3,6), Y63–65, zone checks, air at feet and head and solid safe support. It requires a grounded home recheck within eight, off ladders. No digging, escalation, ladder fallback or midpoint retry. The iron step budget is 600 s. Walking gets at most 90 s, capped by remaining step time less 1 s, with up to 500 ms to settle after success. Both visible requests had 90 s. All three failed within milliseconds.
- In goals.js the idle fallback calls plan.js G.enterShelter. At this 3D distance (over 6 and at most 12) the nearest exterior radius-one goal gets a plain attempt then an escalation-enabled attempt. Both say dig=false and 90 s. In skills.js dig=false starts plain, while escalate=true permits Reach to switch to digging and placing after failure. The default escalation cap here is 360 s in physics ticks, separate from plain walking. The final bed walk uses radius 1.5 then 2 if needed, 30 then 60 s, escalation off. The trace does not resolve which final radius succeeded.
- From 09:26:25.500 through 09:27:52.771 telemetry counted 3 iron, 125 light-home, 2 tool-kit and 3 home noPath events. No search timeout in that interval. The five slow path_update emissions ended at 09:26:29.406, 33.950, 39.757, 43.270 and 52.199 (3032, 3482, 3619, 1904 and 7835 ms). All fell inside the 42,076 ms light-home displacement. They nest in physicsTick. The 1904 ms event is additional to the four highlighted by the stall diagnostic. join.js synchronously appends noPath narration, but handler timings do not isolate that write as the cause.
- The iron reason was "no path back to home level" three times. Retry shadow recorded no-effect twice by attempt two, zero reopens, and recommended waiting. The forbidden classification belonged to light-home. Neither blocked iron. Each iron attempt emitted its own noPath. No negative route cache appears in this S.goto → Navigator path. Movement objects are reused, and the item pickup ban is unrelated.
- The mission closed at 09:27:38.518 on the third consecutive failure, 0/16, 42,913 ms charged over 73,006 ms elapsed, three runs, two displacements (light-home and pursue), zero interrupts and zero denied holds. The separate 26,075 ms mission-hold wait is excluded by missions.js stepEnded. Failure count takes precedence over no-progress. The 30-minute kind backoff followed closure. No ladder stock check or shaft entry resolved the preparation gate.

## Smallest safe change to evaluate

Keep preparation walk-only. After a confirmed stationary local noPath in empty preparation, allow the existing ordinary home fallback **once during the existing iron cooldown**, in place of an otherwise idle mission-hold, only when the normal home owner and shelter-door conditions already apply. The candidate window began at 09:27:12.218. Recheck all fallback priorities at selection time. Leave the two failures charged. Never report home as a successful iron step or reset its streak. Bound the whole operation by the remaining cooldown and step deadline, including retries, or skip it. A bare G.enterShelter call is insufficient. S.check polls deadlines between operations while S.aborted checks context cancellation only. Propagate the absolute cutoff to active navigation and stop on expiry. Charge actual work normally, never as idle wait. Resume through the unchanged grounded preparation check. Do not call unrestricted Reach on the bed, bypass protection, change priority over other eligible work, or extend a budget. A failed recovery must leave the next iron failure terminal. This scheduling proposal is untested. If the existing owner cannot run within those bounds, retain the hold.

The synthetic test uses production expedition.walkHome and the real navigator over a simulated stone stair. Two unchanged walks generate two noPath events. Enabling escalation only in the control clears one overhead stone and reaches the same safe landing with the same budget. This isolates a sufficient mechanism. It does not reconstruct the private map, exercise scheduling or authorize terrain edits by iron.

Verified on checkout 65b9356 with the relevant route and navigator unchanged from 387c632. Both targeted files passed serially (17 tests).

~~~sh
node --test --test-concurrency=1 test/iron-home-obstruction.test.js test/iron-home-preparation.test.js
~~~

## Offline decision on 723ca70

Retain the hold. The window is reachable, but stopping the navigator at the deadline still allows a new dig request. No production changes.

The sealed stair in test/iron-home-preparation.test.js uses the real picker, iron step, skills and navigator with a reduced step list. A stationary noPath, an eligible synthetic 42 s lighting turn and another stationary noPath leave two failures, zero cargo, no plain pick and a 30 s cooldown. After the hold the third failure closes the mission. A separate loaded return stays on its cargo leg.

Accounting clarification for the trace above. In this isolated run, missions.js stepEnded skips the hold for runs and failures. X.steer charges elapsed time on the next pick while active. Two simulated 100 ms walks cost 200 ms before the hold and the active total reached 30,500 ms after its 30,300 ms wait. The paused lighting turn was excluded. The historical total alone does not establish which interval was excluded.

Separate controls call the ordinary G.enterShelter directly. On this stair only the exterior retry escalates. The bed walk stays plain. With simulated digging, grounded iron preparation subsequently advances to the shaft gate. A noDig circle at the start suppresses every escalation.

During the exterior retry the test expires the step clock and calls Navigator.stop while tool equip is pending. A second case invokes the context abort callback instead. Both record a stone dig request **after** stop returns, before StepTimeout or AbortError reaches the caller. The recorder makes no edit. Reach.digCell awaits equipFor and lookAt before bot.dig without checking the stopped run again. Fixing only that call would leave similar placement continuations, pathfinder's own equip-to-dig callback, in-flight edits and breach cleanup to bound. A picker timer or a race that returns early cannot guarantee the required cutoff. This needs cancellation support across navigation and terrain actions before any substitution is safe.

Verified offline with 140 passing tests.

~~~sh
node --test --test-concurrency=1 test/iron-home-obstruction.test.js test/iron-home-preparation.test.js test/autopilot.mission.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js
~~~

## Follow-up to the late dig audit (3eef2f8, cherry-picked from d23837a)

The iron hold, cooldowns, cargo policy and terrain permissions remain unchanged. The two original assertions recorded a stone dig after stop on the manual Reach path. They now require zero dig requests. Ordinary autopilot navigation passes the captured step deadline and context through its abort predicate. Reach checks the originating run again after tool preparation and aiming, before digging or placing. Interrupted repairs remain pending without consuming another retry. Dig movements are released at handoff because restoring movements clears controls.

The sealed stair exercises the real navigator with a simulated bot. It covers deadline plus stop, deadline alone, context abort, a replacement goal, and a replacement followed by the old abort callback. It checks the resulting error, absence of further walks and digs, listener counts after warming the movement index, released dig mode, and the forward key and replacement goal. The ordinary simulated success still opens the stair and reaches the shaft gate. Separate tests interrupt manual digging on failed tool equip and aim, breach repair on equip, aim and a rejected placement, and pillar re-equipping while another owner holds jump.

These checks cover new requests from the manual Reach code. An edit already passed to Mineflayer may still finish. The independent pathfinder equip callbacks and ladder construction are outside this fix. No global cutoff for terrain edits has been established. Keep the hold.

~~~powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test --test-concurrency=1 test/iron-home-obstruction.test.js test/iron-home-preparation.test.js test/autopilot.mission.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/nav.reach.test.js test/motor.test.js test/pickup-navigation.test.js test/fix-flag-jumping-step.test.js test/nav.ladder.test.js
~~~
