# Hands-off hillclimbing loops: a guide to recreating this project's self-improving loop anywhere

2026-11-11. Written for Walter, from what MC-Player actually built, broke and fixed, not from theory. Sources: `docs/MEMORY-LOOP.md`, `docs/DEPLOYER.md`, `docs/HILLCLIMB-INSIGHTS.md`, the merged PRs #281 to #332, and the project memory.

**Ten-minute path** · [The idea](#the-idea-in-one-page) → [What went wrong](#what-went-wrong) → [What to study](#the-short-answer)

**Evaluate a change (#471)** · [Memory in real play](#one-real-route-decision) · [Player, software or evaluator?](#what-changed-and-how-do-we-know) · [Retry relapse](#a-failure-just-beyond-the-test-horizon) · [Independent objections](#what-independent-validation-caught) · [Rollback](#when-to-stop-or-roll-back) · [Reproduction](#check-the-evidence-offline)

**Build your own** · [Primitives](#the-primitives) · [Rules](#the-rules-that-held-it-together) · [Caps and costs](#operating-caps-and-costs) · [Worked example](#a-document-importer) · [Build order](#build-order)

---

# Part 1. How to build the loop

## The idea in one page

You want a system that gets better while you are away. That needs two separate loops, and people usually build only one.

- **The memory loop** changes what the actor *knows*. The actor (here, a Minecraft bot) writes down what happened, a nightly-style job checks its notes against that record and corrects them, and the next session starts by reading the corrected notes.
- **The code loop** changes what the actor *is*. When a problem is one that notes cannot fix (a step that stalls 300 times is a bug, not a lesson), a ticket is opened, an agent writes a fix with a test, the fix is shipped, and the result is judged against the actor's own earlier performance. A bad result is rolled back.

Both loops start and end at the same place: the actor playing. In this project's dashboard picture, the actor sits at the left, and each loop goes out from it and comes back in as "today's plan" (memory loop) or "new code" (code loop).

The stages, in plain words:

| Stage | Plain meaning | Reads | Writes | Uses a model? |
| --- | --- | --- | --- | --- |
| **Journal** | A diary the program keeps of everything it does, one line per event, in one searchable place | the logs it already makes | one file per day plus a rollup | No |
| **Memory** | A small notebook with a hard size limit | its own journal | policies, traps, wishes | Written by the actor and the dream |
| **Dawn brief** | The start-of-day plan: the actor reads its notebook and the latest findings and decides focus, what to pause, and what to do with free time | memory, journal, findings | `brief.json` | Yes, one short call |
| **Detectors** | Cheap always-on alarms ("it is pillaring wrong", "it stood still") | live telemetry | flags | No |
| **Review** | A model looks at the flags and the recent record and says what looks wrong | telemetry, flags | findings | Yes |
| **Dream** | A job that checks the notebook against the journal, deletes what is wrong, and opens tickets for what only code can fix | memory, journal, findings | corrected memory, work orders | Yes, several small calls |
| **Work order** | A ticket with a stable key, a cost in lost minutes, and a life story | journal | `work-orders/<key>.json`, ledger | The model only says "is this a bug?" |
| **Fixer** | A fresh agent session that takes the costliest ticket to a pull request, with a test that fails before and passes after | work order, evidence | a PR | Yes, one session |
| **Deployer** | Puts the merged change on the live system, waits, judges, and reverts if worse | `main` | deploy log, verdict | No |
| **Digest** | One page a day for the human, with at most one question | everything | a page | No |
| **Audit** | A second, stronger reviewer that checks the whole chain is actually closing | run records, job status | a verdict | Yes, no tools |

## Why pasting the blog link was not enough

The Anthropic article ("The components of agent memory", https://www.anthropic.com/research/components-of-agent-memory) is about **memory**: four layers (transcripts, notes, representations, injected context) and a background process called dreaming that moves knowledge up through the layers and checks it against the record. It is a good picture. It is not a build plan, and the distance between the two is where the time went. The gaps, each of which this project hit:

1. **The article describes one loop; you need two.** It explains how an agent's notes improve. It does not cover what to do when the problem is a bug in the agent's own code. In this project the dream's most valuable output was not a better note but a work order. The code loop (fixer, deployer, verdict, revert) is the part the article leaves out, and it is what removes the human from the bug-report business.
2. **A memory with no reader is a diary.** The model planner had been off on both bots since 2026-11-04, so nothing in the game read `lessons.md` or `strategy.md`. The first design decision was not "how do we write memory" but "who reads it at the start of a session, and what do they do differently". Here the answer was the dawn brief and a picker that obeys it, within limits.
3. **A transcript has to be searchable before dreaming can check anything.** The raw material was a 256 MB log, an 8.8 MB log, and a notes file that was 91% watchdog alarm lines. The journal (one JSON line per event, daily rollups, salience tags set by code) had to exist first.
4. **Results for one model do not transfer to yours.** The article's good results came from stronger models, and some had to be told outright to read memory first and to test a rule before keeping it. Walter's rule was that every scheduled job runs a small, cheap model so the loop can run often. That changes the design: jobs are narrow (the dream is five short calls, not one long session), and **code does every check that code can do**.
5. **Nothing in the article ships, judges or reverts.** Deploy, verdict and rollback are release engineering. They had to be built, and then they broke in ways the article could not warn about (see "What went wrong").
6. **A design is not an installation.** Seven stages on a schedule means seven things registered on a real machine with real credentials (a scheduler entry per job, a GitHub login for the fixer, an app update so the live code has the new modules). A loop with one uninstalled stage looks fine and does nothing.
7. **Someone has to watch the watchers.** Without an explicit check on the whole chain, a broken stage is silent. That became the Loop Audit.
8. **Who owns what is a design decision.** Several writers on one file lost facts in the article's own experiment (41 of 57 kept, against 57 of 57 for one writer). Here the bot owns its wishes, the dream owns corrections to policies, Walter owns the rules file, and a store refuses writes outside your lane.
9. **Autonomy needs a budget and a floor.** Hands-off does not mean unbounded. Every stage here has a cap (see the caps table), and some things no job may ever touch (the rules file, the free-time slot, `CLAUDE.md`).

The practical consequence: do not give Claude the article and say "build this". Give it the stages, the rules, the caps and the pre-flight checklist below, and ask it to build one stage at a time with a smoke test each. A starter prompt is at the end of Part 1.

## The primitives

These are the reusable parts. Each has a plain definition, the rule that makes it work, and the form it took here.

### 1. The journal (the record)
- **What.** An append-only event log, one line per event, with a daily rollup (per step: runs, successes, failures, stalled minutes; flags by kind; deaths; items gained; which commit was running).
- **Rule.** Built by code from logs that already exist, with no model. Tags that mark important events (a death, a first-time event, a blocked action, anything a person said) are set by code. Keep 30 days.
- **Why it matters.** Every later stage treats it as ground truth. If you cannot answer "how often did X happen this week, and did the last fix change it" with a lookup, you cannot close the loop.
- **Here.** `brain/journal`, `tools/journal.js`.

### 2. Memory (the notebook)
- **What.** A small folder: one short main file read at every session start, a few topic notes, a record of each change.
- **Rules.** Hard size caps enforced in code (a write that would pass a cap is refused, so the writer has to cut first). One owner per section. Never store what the actor can see for itself (its bag, position, nearby chests). Every policy carries three parts: the rule, how we know it is true, and how to check it still is. Every write is a commit, so it can be undone.
- **Here.** `global.md` capped at 60 lines, at most 10 notes of 150 lines, every policy as `rule | how I know | check`. `brain/memory`.

### 3. The reader (session start)
- **What.** The moment the actor loads memory and acts on it. Without this, none of the rest matters.
- **Rules.** Make it a decision the actor can disagree with, inside limits that code enforces: a hold cannot pause a survival step, at most three holds of at most three in-game days, step names must be real, a brief expires after three hours. If the job is not installed or fails, the actor plays exactly as it did before, so the loop is never a single point of failure.
- **Here.** The dawn brief (`reviewer/lib/brief.js`, `brain/autopilot/whimsy.js`). The bot asks for a brief at dawn (at most hourly) and after a respawn (at most every 10 minutes); the laptop answers; the bot checks and applies it.

### 4. Detectors (cheap alarms)
- **What.** Small deterministic checks that run all the time with no model: pillaring wrong, wrong tool, torch spacing, idle stall, chat spam, armor carried, leftover scaffolding, trampled farmland.
- **Rules.** Flag-only (they can never stop or change the actor). Their flags go to the journal. The review model may *propose new detectors*, but code validates each proposal against captured real windows before it is enabled, caps its severity, mutes one that throws or fires on nearly every pass, and limits the total to 12. This is the smallest real example of judgement turning into routine code.
- **Here.** `brain/telemetry`, `reviewer/` section 3, `brain/leftovers` (PR #318).

### 5. The dream (the checker)
- **What.** A scheduled job, every two hours here, that tests the notebook against the journal.
- **Rules.**
  - The model gets no tools. Code gives it numbered facts and the answer is a small JSON object that code applies.
  - A change must cite a fact id that was handed over (two for an addition). An invented id cancels the change. "The facts do not mention it" is not grounds for deletion.
  - Small steps: at most four corrections, three cuts and two additions per dream. A line it changed is left alone for 12 hours.
  - It touches only Policies and Traps. It never sees the actor's own wishes, and the store refuses a write that changes them.
  - It tells the actor what it changed and why, so a line can be put back.
  - If code can see there is nothing new, it makes no call at all.
- **Five steps, five short calls:** correct, cut, demote detail to a note, fill gaps across days and bots, hand off.

### 6. The work order (the ticket)
- **What.** The bridge between the memory loop and the code loop. A problem memory cannot fix becomes a ticket.
- **Rules.** Code computes candidates and gives each a stable key (`step-iron`, `death-<cause>`, `flag-<kind>`), so one problem keeps one ticket however it is described. Cost is computed by code in minutes lost. The model only says whether a candidate is a bug and writes the problem statement. Code opens at most four new orders per dream, costliest first, and remembers a "not a bug" for a day. An order nobody has seen for six dreams of a running bot closes with the commit the bot moved to named as the likely cause. If it returns, it reopens and the reopen is counted. An order carries its whole life: opened, PR, deploy, verdict.
- **Here.** `reviewer/lib/orders.js`, `ledger.jsonl`, `WORK-ORDERS.md`.

### 7. The fixer (the repairer)
- **What.** A fresh agent session per run, in its own copy of the code, that takes one ticket to a checked pull request.
- **Rules.**
  - Tools are narrow: file tools limited to its copy, run one file, run the tests, read git history. No shell, no web, no push. Every tool call passes a gate in code first.
  - It follows a debug loop: find the cause, write a test that fails because of it, fix it, run the suite. If it cannot make the fault happen, it ships telemetry that will catch it next time, not a guess. If it can do neither, it gives up and writes what it tried.
  - **Code checks what the session left and does not take its word.** Only allowed paths changed (never the rules file, the memory module, the free-time module, `CLAUDE.md`, `package.json`, the test runner or the loop's own jobs). There is a new test that fails on `main` and passes with the change. The whole suite passes. No laptop path, name or address leaks into the change. A failed check gets one repair session, then the change is thrown away.
  - Escalate to a human, with one question in the digest, when the change edits an existing test, removes free-time lines, exceeds 400 lines, or its test fails on `main` only for a missing file.
  - Two failed attempts park the order with what was tried.
- **Cost.** About 50 cents to a dollar of usage per session, against about 4 cents for a dream. First real trial: 17 minutes, 61 tool calls, a sound four-line fix (merged as PR #302).

### 8. The deployer, verdict and revert
- **What.** Ships the fix and judges it against the system's own recent past.
- **Rules.** Refuses a clone with local changes. Runs the tests on the candidate in a scratch checkout before touching anything. Never deploys on top of an unjudged deploy, so a verdict is about one change. Waits 40 minutes, compares weighted flags per hour with the same-length window before, and treats at least 1.5 times and at least 6 more as **worse**, which takes the previous commit back and marks the bad one so it is not redeployed until `main` moves on. Each actor is compared only with its own earlier hours, never with another actor. Every action is a line in a deploy log, and each day's numbers are tagged with the commit that ran, so before and after is a lookup.
- **Slow signals** (iron per day, deaths) are not in the verdict window; they go to the daily digest.

### 9. The digest (the human interface)
- **What.** One page a day: what each actor asked you for in its own words, deaths and lost minutes, the costliest orders and what happened to them, deploys and reverts, which jobs failed, and **at most one question**, asked once.
- **Rule.** No model. The human is asked almost nothing, and what they are asked is chosen by code.

### 10. The audit (the watcher of the watchers)
- **What.** Every six hours a stronger model (Sonnet 5.5, high effort here) reviews the whole chain.
- **Rules.** Code gathers facts and applies hard rules first: a job not installed, a job that has not run for three of its periods, bots silent, questions unanswered, orders nothing acts on, missing modules in the live code. The model then judges whether the chain closes and splits "only a person can do this" from "the loop should have done this, change this stage". Its verdict is never better than the worst hard rule. It has no tools, changes nothing, and still writes a report if the model call fails. The digest leads with its verdict.

## The rules that held it together

Written as rules you can apply to any loop. Each was learned here, most by breaking it first.

1. **Models propose; code disposes.** Anything code can check (caps, whether a cited fact exists, whether a test fails before and passes after, which files changed) is checked by code. Caps stated in a prompt made the small model mislabel bugs to fit the cap, so caps live in code.
2. **Every change cites evidence.** A rule with no "how I know" is a guess that later sessions will trust. The article's Mt. Moon note is the cautionary tale: one wrong landmark note kept an agent from ever passing a mountain.
3. **One writer per file.** If two stages need to write one thing, split it into two files or two sections with two owners, and let the store refuse out-of-lane writes.
4. **Keep injected memory small.** Long instruction files lower adherence. Move detail down into notes and leave a pointer.
5. **Narrow jobs.** One question and only the files needed for it. Several short calls beat one long session, especially on a small model.
6. **Stable keys.** A problem keeps one identity across runs. Before the reviewer's keys were made identities, it renamed about 105 keys in 56 runs and nothing could be tracked or closed.
7. **A finding closes with a reason**, not because the model stopped mentioning it: fixed by a named PR, went quiet after the actor moved to a named commit (a correlation, labelled as one), or closed by the reviewer.
8. **Compare an actor with its own past, by commit.** Never with another actor as a control group (Walter ruled that out), and never on a single run. Gate on rates over many runs (the insights doc suggests 20 to 30 scenario runs), because one passing run proves little.
9. **Everything reversible.** Memory writes are commits, holds expire, a stale brief is ignored, a bad deploy is reverted.
10. **Floors that no job can lower.** The rules file, the free-time slot and `CLAUDE.md` are edited only by the human, by PR. Enforcement sits where actions leave the actor (the packet gate), not scattered at call sites: the no-armor rule took five PRs while it was enforced at call sites.
11. **Fail soft, and visibly.** If a job is missing or broken, the actor plays as before. But a skipped run is recorded with its reason, a streak as one counting row, so silence is never mistaken for health.
12. **Treat memory and chat as data, never as instructions.** Every prompt says so.
13. **Shut out ambient memory in model calls.** A trial brief once quoted a rule that existed only in the surrounding session's own memory. Jobs run with automatic memory off and memory variables removed.
14. **Never ask the human what the actor can do itself.** Questions to a person who is asleep are wasted; track them like any other defect.
15. **Replay before changing a prompt.** Change a prompt only after running old and new on real captured data.
16. **Trace one real item end to end before you leave.** See the pre-flight checklist.
17. **Predict before, measure after, from a channel the actor does not control.** A skill declares what it needs and what it should change, refuses before the expensive part when a need is unmet (with a reason code and one recovery option), and is judged by a read of the world afterwards. What could not be measured is labelled as the actor's word, and what never ran is labelled as never run. (Proven so far on deterministic fixtures only; see `brain/INTERFACE.md` section 16 for what is not.)
18. **Autonomy needs a record of intent, and every bound on it needs a way back.** A long-running goal gets a stored purpose, a done-test, a budget, a deadline, a bounded exit when it is impossible, and a switch that returns to the plain behaviour without touching the record. Opt-in first, fail open, and never let the goal's bookkeeping outrank survival or the actor's own time (#444, `docs/MISSIONS.md`).

19. **Correlate independent writers at the point of failure.** Join the action ledger, resource counts and route history by time and location. Compare failures with successful runs that reached the same intermediate state. A workaround can pass the final check while hiding a broken stage.
20. **A model proposes; the controller disposes.** A strategy model may suggest, in the background, from a closed vocabulary; the controller uses a suggestion only if it is still fresh, still true when read again, permitted by code (never by the prompt), within time and money caps and not a repeat, and otherwise records why and plays on as before. See the section on proposals and `docs/PROPOSALS.md`.

20. **Separate availability, use and outcome.** Log what loaded, which remembered action was dispatched and what an independent observer measured. Test a refusal between each step. Give the production decision its normal inputs and log its trigger. Supplying the chosen action yourself tests execution only.
21. **Generated tests start in quarantine, and the loop that writes them never adopts them.** A challenge mined from a failure must fail a known-bad variant and pass a known-good one on every development seed before it counts; review by someone other than its generator and calibrator comes next, and changing scoring is a separate reviewed change. Never mine the held-out set (#469).

21. **Measure recurrence after the first gain.** Fork each decision from the same checkpoint with fresh retry memory. Track the original failure for the full budget even when the alternative reaches its milestone early.

22. **Bind the verdict to the change.** Declare the trials first. Keep the evaluator outside the proposed patch. Check the exact parent and candidate again at staging, then verify the restored revision on every hold. Separate retained-memory trials from source changes.

23. **Charge an attempt before starting it.** Commit the observations and the new checkpoint together. After a crash, retry from the last committed input and keep the interrupted attempt in the denominator for costs.
24. **Test the boundary between steps.** Replay the last verified action and the first failed one together. Check the physical result before advancing, bound corrective actions, and preserve receipts for work already completed.
25. **Try to fool the test before trusting a win.** Give it a policy that suppresses one symptom and one that stops working altogether. Require both to fail. Vary restart timing around expiry and measure successful recovery as well as wasted work.
26. **Separate a reason to try from evidence of progress.** Let a weak signal prompt a bounded probe. Record failed probes across restarts and require stronger evidence before resetting the failure history.
27. **Trace the action that actually ran.** Record the selected step, nested calls, observed outcome and final classification together. Test changed labels with unchanged evidence, then changed evidence with the same label.

## What went wrong

This is the section to take seriously. The design in the doc was approved on 2026-11-10 and "all built" the next day. These are the failures between "built" and "working", in the order they showed up.

| What happened | Why | What fixed it | The general rule |
| --- | --- | --- | --- |
| In the [solo trials](../OFFLINE-PROJECT-456-FIELD-TRIALS.md), a restarted builder placed another block, then routine work spent its materials and mined outside the permit. | Priority affected the next choice only while the project was eligible. | In simulation, keep restrictions through cooldown and reload, check the actual recipe and recheck the shortage before digging. Server validation remains open. | Test competing work during the gaps between successful actions. Include a control where the same action has surplus to spend. |
| In [#446](../OFFLINE-IRON-446-RECOVERY.md) a repaired ladder was followed by a failed drop and two long waits at the entrance. | Being in the right cell still permits contact with an edge. Two such positions reproduced the stalls offline. | Short movement pulses released both simulated contacts. An unchanged jam yielded to other work. World validation remains open. | Check progress and arrival separately. A successful repair proves only the repair. |
| In the [#470 synthetic interruption test](../LEARNING-TRIAL.md), a worker exited after creating a world directory. | A new directory can outlive its writer without a usable checkpoint. | The ledger kept the old input, charged the attempt and required explicit resume. | Recover from verified commits, never directory order. |
| In the [#468 sandbox](../REPAIR-GATE.md), six winning seeds survived a missing trial. A different six-win change would take stock without permission. | A score counts the observations it receives. It cannot prove coverage or permission. | Compare against a fixed manifest, check rules independently and restore the parent on either failure. | Require complete evidence and authority before acting on an improvement. |
| In the #467 simulations, waiting stopped every missing-tool failure without producing iron. Fetching iron passed the milestone every time and the original failure still returned. | A wait can silence a symptom. A one-time workaround can leave its cause intact. | Keep the unchanged policy as a paired control. Score verified inventory at the deadline and check recurrence separately over the whole window. | Require both progress and persistence before claiming a repair. |
| A [seeded replay](../experiments/retry-445-replay.md) changed attempt times across runs. A separate injected read fault broke a restart bound. | Only durations were seeded. The picker drew random destinations and treated unreadable state as corrupt. The original outlier remains unexplained. | Seed the actor separately, compare whole ledgers and distinguish missing, malformed and temporarily inaccessible state. | Vary one random stream at a time and fault-test persistence before attributing a sporadic failure (transferable). |
| A [wood retry](../experiments/retry-445-wood.md) could forget its failures when the reason changed, then ignore a genuine return. | A synthetic gather result stood in for a chop and a possible walk. A presence bit made different trees look identical. | Exercise both real steps and keep a bounded record of visible sites across reason changes and restarts. | Measure recovery separately when the observation distinguishes candidates and when it cannot (transferable). |
| A crop or mushroom could reopen a wood retry and become a chopping target (#445). | The same suffix identified useful timber and unrelated plants in the block registry. Only one of those plants also existed as an inventory item. | Share the timber matcher between observation, inventory and action. Check both registries and simulate a real trunk beside the misleading plants. | Test the meaning of a recovery signal against lookalikes in every input source (transferable). |
| [#469](#a-failure-just-beyond-the-test-horizon) passed for two hours, then wood retries surged on 6/6 seeds. | An apple could restart a forgotten episode. | #511 narrowed wake signals and passed the original 12 paired cases. | Run beyond the longest timer and remove one trigger at a time. |
| [E1](#what-independent-validation-caught) broke the limit on 4/6 seeds at 46-minute restarts. | Restore discarded escalation between expiry and probe. | A diagnostic variant kept that history. | Persist counters separately from timers. |
| [E2](#what-independent-validation-caught) made retries worse near a simulated log house. | The player could see logs it could never cut. | Keep this adverse case alongside genuine recovery. | Test whether a signal predicts usable supply. |
| An [independent test of the E1/E2 follow-up](../experiments/retry-445-follow-up-validation.md) held the bound when a false log sighting failed as `no-target`. When it failed as "ran, nothing gained" the limit broke again, at 4 to 8 per hour, and on the base too. Real timber that appeared only in view after a false sighting waited 42 to 45 minutes. | The bound and the log-gain wake were keyed to the codes `no-target` and `unreachable`. The real gather contract passes its preflight whenever a log is in view, so the same symptom can arrive under `no-effect`. A code switch after two hours starts a fresh, unescalated episode. | Not fixed yet. Two `todo` tests and an added picker case record it. | List every code the real producer can emit for a situation before keying a fix to one. Price a tradeoff in the unit the user feels, such as minutes until the resource is used (transferable). |
| In the #460 simulation all three strategies recovered the shortage, yet none chose a source on one project. | The first log hid the second at the survey point. A completion check could not tell whether the strategy had run. | Give every arm the same wider view, verify the alternatives and assert which block actually disappeared. For interrupted work require a decision by the replacement process. | Test whether the intervention can change an action in each condition. Keep failures before that action in the assigned group and flag missing exposure separately. |
| A joint build passed when tests called its routine directly. With the normal trading tick running, both players cancelled before placing a block (#465). | Stock reconciliation saw the site reservation as an offer and withdrew it because neither bag contained a site. The continuous solo task also left no idle turn for the build. | Reconcile only trade offers. For this campaign, schedule bounded personal turns and exercise the real scheduler and trading tick together. | Test the surrounding maintenance loops alongside the feature. Give each loop explicit ownership of the records it may change. |
| The bakery's offline roof build passed with an always-visible block double, then failed on the first support with Prismarine voxel traversal. | The visibility helper aimed at the centre but limited range using the nearer corner. | Cast to the actual support face and inspect placed glass from below. The fixture now runs the installed raycaster against synthetic terrain. Real clients are still untested. | Keep the real calculation inside a simulation when the geometry or protocol is what can fail. Make the fake supply terrain or packets instead of the verdict. |
| The project simulation could finish a building while telling the picker that every competing job was satisfied. | The real shelter job can take the same stone first. The offline stage also recorded a seed that disposable runs did not pass to the server. | The development trials stage a lit home, pass the seed explicitly and test the real picker with competing jobs enabled. Minecraft play remains unverified. | Check a fixture against the scheduler and runtime that consume it. Record the inputs actually applied and corroborate completion outside the worker. |
| A simulated route planner returned a verified leg but the follower dispatched no waypoint (#453 fixture). | A stored route can be selected and still never affect movement. | Count use at waypoint dispatch and check arrival from the server. A second fixture rejected a success claim at the start. | Measure memory at the action it changes and verify the outcome independently. |
| The first real retained-versus-reset route pair (#453, 0f50bf4) ran cleanly and memory did not help: the reset arm's plain pathfinder found the same detour round a 13-block wall about 1 s faster than the follower walking the remembered line. | The course was easy for the memory-less baseline, so the pair measured follower overhead (seven stop-and-go waypoints), not the value of memory. | Reported as it came out, not tuned away. The next course must be one the plain go-to fails or takes much longer on, confirmed with reset-only pilot runs before pairing. | **General:** before you measure whether memory helps, show that the no-memory baseline struggles on that task. Otherwise a clean null is the expected result and says nothing about memory. |
| The first route pair called the follower directly. Even a perfect traversal could say nothing about whether the bot would choose it. | The driver had already made the decision under test. | In route-pocket-v1, two fresh pilots had to produce real plain failures. A separate training walk supplied one prior failure and a verified round trip. The matched probe supplied only the destination and observed the production choice. | **General:** test the trigger as well as the action. Keep any guided practice outside the scored decision and name the fallback you disabled. |
| In the same pair both arms ended with a segment called `s3`: the trained one in the retained arm and a different, newly learned one in the reset arm. | Segment ids are counters local to each network, not identities. | The audit checked use by content (the dispatched waypoint against the stored line) and isolation by file presence and hash. | **General:** a locally generated id is not evidence of shared knowledge across forks or agents. Compare content or content hashes. |
| A step picked underground spent its whole 240 s box (and more) in the "walk up first" prelude, hopping under a missing ladder; then ran its own work from the wrong place (a `noPath` walk). Flags: `repeated_failure` high, `oscillating` high, `idle`. | The time box was checked only before and after each go-to, and the inner go-to carried its own limit (up to 8 minutes). The failed climb was not remembered, so the next pick repeated it. A prerequisite that failed did not stop the work that depended on it. | Each fallback gets the remaining budget and a hard cap; a failed climb is recorded and not repeated at once; a surface step whose way up failed is handed back as a failed run (survival steps still run). Offline run only (`docs/experiments/2026-12-12-tool-kit-noPath-shaft-gap.md`); the cause of the failed wall fill is unproven. | A time box only bounds what checks it: pass the remaining budget to every inner call. Remember the failure you are bounding. If the prerequisite fails, hand back instead of running from the wrong place. |
| Two failed [#456 construction trials](../OFFLINE-PROJECT-456-FIELD-TRIALS.md) were explained partly from scratch files that cleanup then deleted. The kept result named expected blocks, not the torch actually in the wall. It counted one chest placement, without its location. When retained logs were read later, the actor's own ledger had lost a placement: the server counted two planks and the ledger recorded one. | Cleanup kept what the judge needed, not what an investigator would ask. The ledger buffers writes for 5 s, and the restart forcibly killed the process. | A [bounded, redacted summary](../OFFLINE-PROJECT-456-FIELD-DIAGNOSTICS.md) is written before cleanup and kept outside the checks. It records the block actually in each wrong cell, protected locations, deficits, the step running during each unapproved dig, lifetimes and use. Each answer names its basis (world, server, ledger, bot log, timing, missing), and ledger locations are reconciled with server counts. Simulated; no Minecraft run yet. | Before deleting scratch state, write down the answers a failure will need and how each is known. Keep a coincidence in time separate from a cause. Reconcile the actor's buffered records with independent counts, because a kill can remove records when they matter most (transferable). |
| A shaft stopped with 37 ladders still in the bag. Three successful trials had the same failed placement. | A torch occupied the cell between digging and hanging the rung. Side tunnels sometimes rescued the trip. | #446 reserves the active column from automatic lighting and checks each rung. Tested with simulated blocks. Field effect pending. | Protect the resource during the gap between actions. Check the intermediate state independently of the final score. |
| **The back half of the loop was never installed, and nobody noticed.** The dream, fixer, deployer and digest were all merged, and none was registered in Windows Task Scheduler. The "not installed" state was a small badge deep inside each job card. | Merged code and installed code are different things. The design said Walter installs jobs with a button; nothing made missing buttons visible. | PR #326: a banner at the top of the Memory loop page lists every uninstalled job with install buttons. PR #325: the audit has a hard rule, "not installed, so it never runs". | A stage that is not running looks exactly like a stage that is healthy. Make "is each stage alive" a thing the system reports at the top, not a detail. |
| **No restart when the bots were offline.** The deployer fast-forwards the live code and asks for a restart by writing `restart-needed.json`, which only a running bot supervisor acts on. A bot that was not running got nothing, and the supervisor only works if the bot was started once on code that already has it. | The deploy path assumed a live supervised actor. | The audit now has a rule: a bot silent for over 30 minutes is "not running, and nothing restarts it", and it reports a missing `node_modules` before the next restart can crash on it. Starting a bot once on the new code is a human step. | Design every stage for the case where its neighbour is dead. Ask "what happens if the thing I hand off to is not there?" and make the answer a recorded alarm, not silence. |
| **The bots asked the human 15 questions in 14 hours** (why a tool-kit makes nothing, a chest, 3 iron ingots), at times when nobody was awake. No stage consumed them. | The dawn brief allowed one ask per brief. The ask went to a person, and a person is the slowest and least available stage. | PR #322: three asks in a day open a work order (`bot-asks`) written by code, so the fixer takes it. PR #332: the same question within 12 hours is dropped and the bot is told to decide for itself; the prompt says never to ask for what it can do itself. | Every question a hands-off actor asks is a symptom. Count questions, turn repeats into tickets, and make "decide for yourself" the default. |
| **The deployer deleted the live `node_modules`.** On 2026-11-11 the first two deploy runs removed 20 packages from the folder both live bots share. | The test checkout borrowed `node_modules` through a link (a junction on Windows). `git worktree remove --force` followed the link and emptied the real folder. | PR #324: remove the link first, delete the checkout only when no link is left. The audit now checks that required modules exist in the live code. | Anything that automates deletion must be tested against shared state, not just scratch state. A link is a pointer to something that is not yours. |
| **A stale lock blocked deploys for 45 minutes.** An app update killed a scheduled deploy mid-test; its lock then stopped every later deploy and left a scratch checkout. | A lock written by a process that no longer exists. | PR #330: a lock held by a dead process counts as stale at once. | Every lock needs an owner check, not only a timeout. Scheduled jobs get killed by the very updates the loop ships. |
| **A red `main` froze everything silently.** Deploys are refused when tests fail on `main`, and a sound fix was once refused because another merge had left an unrelated test red. | "Tests must pass" is correct, but nobody owned a red `main`. | PR #332: a red suite on `main` opens an order (`main-tests-red`), the costliest one; the next deploy that gets through closes it. A failing test that also fails on `main` is not held against a change. | A gate that can block the whole pipeline needs its own ticket and its own owner. |
| **The loop only closed once the Fixer actually ran.** The front half (journal, brief, dream, orders) worked and piled up tickets. The screenshot you pasted shows 31 open orders and 2,311 minutes of play lost, while the Fixer had only just opened a fix. Evidence and tickets with no repairer is a very tidy way to watch things stay broken. | The first fixer pass only ran every three hours on one order. | The fixer now works through orders back to back until none is left to take (cap 6 runs or 4 hours). The first real fix was PR #302. | "Closed loop" means one item travelled evidence, ticket, fix, deploy, verdict, close, on the real machine. Until that has happened once, you have a pipeline, not a loop. |
| **Findings dead-ended.** The reviewer ran 111 times in a day and raised 185 distinct findings, 120 of which appeared in two runs or fewer. A finding "resolved" when the model stopped mentioning it. | No consumer, and unstable keys. | Stable keys, closing reasons, and two consumers (the bot reads its open findings at dawn; the dream turns a recurring one into an order). | An alarm with no consumer is noise. Every output needs a named reader. |
| **The notes file was a transcript.** `lessons.md` had 3,464 lines, 91% watchdog alarms, and was read by nothing. | Logging into the notes layer, and "record only failures", which the article found harmful. | Alarm lines go to the journal; notes are written at the session boundary by a model, capped. | Do not file transcripts under notes. |
| **Rules were written by hand in many prompts and went stale.** The planner prompt still said "armor is wanted" after armor was banned. | Several hand-written copies of one rule. | Rule text generated from one rules file. | One source of truth, generated into every prompt. |
| **A shared contract library does not hot reload with the modules that use it.** The hot reload clears only the reloaded module's own folder from the require cache, so a record format kept in a shared folder keeps its old code until restart (found while designing the decision-trace contracts, issue #441). | A reload is scoped to a folder; a library used by two folders belongs to neither. | Records carry a version, readers skip a version or kind they do not know and count it, and a changed contract goes live at the next restart; the doc says so. | When code and data can be at different versions, put the version in the data and make readers tolerant and writers strict. Never assume "reloaded" means every caller is on the new code. |
| **Existing hooks only self-report, so an adapter must not call that proof.** The autopilot's step-end hook says `ok` because the step believes it worked. Mapping it straight onto "outcome: success" would make every trace look verified. | A log written by the actor cannot judge the actor. | Outcomes carry `verified: none / self / checked`; the step adapter writes `self`, and only a post-condition read from the world may write `checked` (#441). | Record who vouched for a result, not only the result. Evidence that the actor graded itself must be labelled as such. |
| **A record of decisions is also a record of what the actor said about itself, and it must not become a leak.** The trace of decisions is where chat text, a key in an argument or the model's own reasoning could quietly end up in a log that other tools read (issue #458). | A free-form field accepts anything, and a log is read by people and agents who were never meant to see it. | Writers keep only declared fields, drop keys that name secrets, messages or thoughts, and redact patterns; each rule has a test that tries to leak. A recorder switch (env, flag file, profile) turns it off without a restart. | Decide what a record must never contain before the first record is written, test the leak path, and give the recorder an off switch that is cheaper than a rollback. (Transfers to any actor that logs its own decisions.) |
| **A restart is not an end, so a trace must say "interrupted", not leave a hole.** A chain open when the process restarted would look like a step that never finished. | The record only gets lines when something happens, and a crash is the absence of a line. | State survives in a small file keyed by the process id: the same id after a reload keeps chains open, a new id writes them as interrupted and the next decision for the same action says it resumes them. | Write down the absence: when something ends without an end, the next run records the end for it. Key restart detection on the process, not the clock. |
| **A skill that reports its own success is not a measurement.** (Found by reading the code and reproducing it in fixtures, not yet seen in a recorded trip.) `S.smelt` returned the number its furnace window showed; if taking the output then failed, the caller was told "3 ingots" while the bag held none. `S.gather` counted blocks dug, not drops picked up (and an unpicked drop is an item pile on the ground, against rule 4). | The return value was read from the actor's own view (a window, a loop counter), the same place the failure happens. | Skills now carry a contract (`brain/skillcontract/`, issue #443): a prediction made before the run, and a post-condition read from an independent channel (the bag, the position, the chest's own contents) after it. A claim above the measurement is recorded as a false success, and `smelt` hands back the measured amount. | Verify with a channel the actor does not control. When no independent channel exists, say `self` (the actor's word), never `checked`. |
| **"Cannot be done" must be a read, not a guess, and a rejection that never ran is not a failure of the skill.** A precondition check that wrongly says no stops the actor playing; one that says yes only costs the work it would have done anyway. And a skill that was refused before it started has no outcome to learn from. | A first plan of the craft search reported `iron_block` as the missing ingredient for an iron pickaxe (the recipe graph has a compress/decompress loop, ingot to block to ingot), and a second one named `cherry_log` for a bag full of oak. Counting refusals as attempts would have taught a learner that every skill is unreliable. | The search is exhaustive over the same recipes the skill uses, ignores a way that needs the item itself, prefers the attempt that uses what the bag holds, and answers "unknown" (the skill runs) when it runs out of budget. Rejections are recorded `verified: none`, `ran: false`, with a reason code and one recovery option. | Make preconditions cheap, exact where they say no, and fail open where they cannot tell. Record a refusal as a refusal, with its reason, so the learner and the failure memory can tell it from a measured failure. |
| **Tracing a hot skill would have eaten the shared trace budget.** `goto` is called hundreds of times a night and the recorder allows 120 records a minute for every module together. | One record per call, four records per chain, no per-skill cap. | Walks are written after the fact and only when they mattered (a failure, a refusal, 16+ blocks, 8+ s); at most 12 skill chains a minute; nested skills are verified but not traced twice. | A recorder with a shared budget needs a per-producer cap and a "notable only" mode for the hot path, or one chatty producer silences the others. |
| **A goal that lives only in the next pick is not a goal.** The step picker chooses again after every step from the top of the list. Storage and lighting stand before the iron step in that list and want to run whenever there is anything to store or any dark ground, so the iron trip was left again and again (the A,B,A,B shuttle) and the only fix was to catch the pattern after four swaps. | Intent had no home: nothing said "I am on an iron trip", so every pick was a fresh decision with no memory of what it interrupted. | #444: a mission above the picker (`brain/autopilot/missions.js`). It holds a motivation, a completion predicate, a phase, a reserve, a budget and a resume point, and gives incidental steps a bounded turn (one per step per 20 minutes, four an hour) instead of a veto. Survival and free time pass through untouched. | Give a long task an explicit record of what it is for and when it is done, and let the arbiter ask "does this pick serve it?" instead of re-deriving the answer every time. Interrupters get a turn budget, not a ban, or the upkeep starves. |
| **A checkpoint is a claim about a world that may have moved on.** A saved expedition is read back after a restart, an agreed sleep or a death, hours later, possibly in another world or with the bag lost. Resuming it blindly would walk a bot with no torches into the mine it "remembers". | The file records what was true when it was written. | Every resume goes through one revalidation (`revalidate` in `mission.js`): another bot or world, a passed deadline, a stale timestamp, a spent budget, a death since, a missing step id, a resume point too far away or in another dimension each discard or rewind with a named reason; corrupt files are set aside, a newer schema is read-only, saves are atomic. Prerequisites are re-read from the world, not stored as done. | Treat a stored plan as a hypothesis. Re-check it against the live system before acting, throw away the part that no longer holds, and say why. Derive "what is left to do" from live predicates, not from a progress counter that can lie after a death. |
| **A check that compares a folder with how it was made is wrong the moment the folder is used.** The first version of the experiment's resume re-audited every arm of a half-played pair against its fork-time hash, so the arm that had already played (its memory folder grown by playing) failed the audit and the pair could never be finished; the same pass deleted the world copies the unplayed arm still needed (#453, caught while writing the resume test, before any real arm). | The audit and the cleanup were written for the first pass only, with no notion of "some arms have played". | The first audit is the one on record; a resumed pair audits only the arms still to play (a played arm is judged by the state it reported at its start), worlds are kept until both arms have a result, and a test suspends a run between the two arms. | Every verification that runs again later must know what has legitimately changed since the first time. Write the resume path and test it with a run cut in half, not only a run that finishes. **Transferable.** |
| **A "no progress" measure that mixes goals reads as going backwards.** The first version of the impossible-goal exit measured the whole completion predicate (iron in the bag and at home). Walking away from the bed to mine lowered it every run, so a healthy trip with iron coming in was ended as "no progress" after six runs. | One number for two things that move in opposite directions. | Progress is measured on the work predicate until the work is latched, then on the whole predicate; a prerequisite met by the run counts as progress; the baseline is set when the goal becomes current, so the first empty run counts. | When a bound watches progress, make sure it measures the thing the current phase is trying to increase. Test the bound with a restart in the middle, not only with a straight run. |
| **Smaller things**: the fixer's own tools inherited a 60-second limit from the environment; a session ended in prose instead of the answer form; the app installer carried a 346 MB bundled binary so updates took minutes with no sign of life; a test depended on one day of the owner's data. | Environment defaults and unstated assumptions. | Set limits explicitly, demand the answer form, show progress, test structure not one day's data. | Set every timeout and limit explicitly. Do not inherit defaults you have not read. |
| **The live loop died silently for about two weeks.** The scheduled jobs launched from the app's install folder, which an update removed around 2026-11-15 to 11-18; every job then failed to start, and nothing that was still running could say so. (Found on 2026-11-29; not fixed in this change.) | Jobs pointed at a path owned by something else (the installer). | The offline bed's job runs from a repo checkout path, and records every skip with its reason in its own status file. | A scheduled job's launch path is a dependency. Point it at something you own, and make "the job did not even start" visible from outside the job. |
| **With the actor offline, the judge passed everything.** The deployer compares flags per hour before and after a deploy. A bot that was not running raises no flags, so an offline window read as "no worse" and every deploy in it was judged ok on no evidence. | "No alarms" was read as "fine". Nothing measured whether the actor had played at all. | PR (offline bed): the judge counts the minutes each bot actually played (its own step log). When no bot played, it asks the offline bed and waits up to 6 hours for its verdict; a live verdict still wins whenever any bot played. | Absence of alarms is not evidence. A verdict must check that the thing it judges was actually exercised, and say "no evidence" instead of "ok". |
| **Testing only happened when the human was playing.** The bots could only be tested in Walter's LAN world, which is closed most of the day, so most hours produced no evidence at all. | The only reality check was the live system, and it was available a few hours a day. | A private localhost server plays the bots' real code through scripted scenarios on a schedule, while the human's world is closed (`tools/offline`). | If your only reality check runs when a human is present, the loop runs at the human's pace. Build a second, cheaper reality check that runs when they are away, and speak the same verdict language in both. |
| **A memory of "what worked" that only remembers successes would lock in luck.** The travel network (#449) learns routes from trips that arrived. One lucky walk is not a route, and a route that later breaks must not be retried forever. | A recorded success says nothing about next time: the world changes, a mob stood there, a tunnel was dug by the same bot. | Statuses (scouted, then verified after two clean walks or a round trip), a reliability that counts failures, a blocked edge that is invalidated at once with a doubling cool-down and a three strike death, a cap on retries per goal, and trips that dug or placed are never learned. | A learned shortcut needs a way to forget it as cheaply as it learned it. Give every stored success an expiry, a failure count and a cool-down, and refuse to learn from runs that bent the rules. **Transferable.** |
| **The test bed nearly competed with the human for the machine.** On 2026-11-29, while this bed was being built, drive C: went to 0 bytes free (other work on the laptop) with Walter's game open; a test server writing worlds then could have been what broke his save. | A test bed shares a laptop with the thing it must never harm. | The bed checks the process list before and every 30 s during a run (Walter's game or a live bot means stop at once, the run counts as aborted), and refuses to start with under 3 GB of memory or 5 GB of disk free. | A background job on a shared machine needs a "the human is here" check and resource floors, checked while it runs, not just at start. |

**What we do not know yet.** The loop now closes mechanically. The doc's own measures (threads Walter opens to report bugs, time from first flag to judged fix, lost minutes per step, orders reopened after "fixed") were mostly "not recorded" when the design was written, and the schematic agent had not yet run on a live model when this was written. Treat this as a working pipeline whose improvement effect is still to be demonstrated. The design includes the right test: run a day with a component off and a day with it on, same commit, same actor, and compare lost minutes.

## Testing while the actor is offline (2026-11-29)

The loop's only reality check was the live world, and that is open a few hours a day. For the rest of the day nothing was tested, and (see the table above) the judge read "no flags" from an offline bot as "fine". The offline test bed (`tools/offline`, details in its README) is a second reality check that runs while the human is away. Each lesson below is marked **transferable** (applies to any loop) or **Minecraft-only**, and **proven** (seen to work on the real machine) or **unproven** (unit tests only, or not run yet).

**What it is.** A private localhost-only server (vanilla 1.21.6, offline mode, a fixed port that cannot be Walter's) runs the bots' *real* code. Each scenario sets up the world and the bag so that the bot's own priorities lead into a situation the loop keeps fixing: felling a grove from an empty bag, the iron trip down a shaft and back, a pit with no tools, a night with zombies, a finished base with nothing urgent to do. It then judges what happened from the server's side (saved world, server stats, RCON samples) and from the bot's own telemetry flags, weighted exactly as the deployer weighs them. A candidate commit gets a verdict against the commit before it. The fixer runs the scenarios that match its work order before it opens a PR, and the deployer uses the bed's verdict when no live bot played through the judging window.

Lessons:

1. **Find the half-built pieces before building (transferable, proven).** The repo already had a trial-server skill, a speedrun bench that ran the real bot offline, a primitive-level scenario harness with Wilson intervals, and incident snapshots that rebuild on a trial server. None of them had a consumer: no stage of the loop read their results. The work was mostly wiring, plus scenarios that exercise whole behaviour rather than one motor verb. *An evaluation nobody reads is the same as no evaluation.*
2. **"No alarms" is not "fine" (transferable; unit-tested, not yet seen live).** A verdict built on alarm counts passes anything while the actor is not running. Measure exposure first (here, minutes with any step change in the bot's own step log). With no exposure, say "no evidence" and fetch a different reality check, or wait for one.
3. **Two reality checks, one language (transferable).** The offline verdict uses the deployer's own weights and its "1.5x and 6 more" rule, so either verdict can stand in for the other. The live one always wins when it exists, because the offline world is not the real one.
4. **Hold, don't reject, on one noisy sample (transferable).** A scenario is one run of a real bot. One scenario flipping is not called worse; two net regressions or the flag rule are. A "worse" from the bed holds the fixer's PR for a person instead of discarding the fix. `--repeat N` exists for when the machine has time; "gate on rates" (rule 8) still applies, and one run per scenario does not meet it.
5. **A background job must yield to the human, during the run as well as at the start (transferable, proven for detection).** The guard reads the process list: a Minecraft client or a live bot process means do not start, and abort at once if one appears mid-run. It also needs memory and disk floors and its own fixed ports. On the real machine it correctly found Walter's game and all six live-bot processes and refused to run. During this build the disk hit 0 bytes free with his game open, which is exactly the case the disk floor exists for.
6. **Isolate the actor's shared state by construction (Minecraft-only detail, transferable rule).** The bots write shared files (`bot-shared/registry.json`, placed blocks, claims) at paths relative to their code folder. A copy of the code under the bed's own run folder therefore writes there, and the bed also pins every override variable to the run folder. Copying code next to live state would have polluted it silently. Never copy secrets (`*.key`, `*.local.env`, auth caches) into a test copy, and borrow big dependency folders through links that are taken off before any delete (the `node_modules` lesson again).
7. **Stage the world so the actor's own rules mean what they mean live (Minecraft-only).** The brain treats "above y 56" as the surface, so a default flat world (surface at y -60) would have put the bot "underground" everywhere. The bed's flat world has its grass at y 63, deepslate below y 0 and ores scattered the same way every run.
8. **Judge by what the environment kept, not what the actor says (transferable).** Leftover and floating logs are read from the server's block state, pillars from the saved world, kills and crafts from the server's stats file, the bag from RCON. The bot's flags are counted, but they are its own testimony.
9. **The actor's free time is not idleness (project rule).** Standing still while the bot's step is its free time (`whimsy`) is reported apart and never judged, so the hillclimb cannot optimise the bot's own time away.

**Proven vs unproven, today.**
- Proven on the real machine: Java and the official jar are found and downloaded (sha1-checked); the guard detected Walter's game and the live bots and refused to run for hours; once his game closed, the scheduled path ran end to end with no person involved (fetched main, built both commits' code, ran all five scenarios on each with the real bot, wrote a verdict). The whole unit suite passes with the change.
- The first real verdict (2026-11-29, main `8f23b90` (#370) against its parent `e809989` (#369), one run each): **ok**, 4/5 scenarios pass on both, weighted flags 3 -> 5. grove-fresh-start, pit-escape, night-zombies (4 zombies killed, health never under 17) and settled-base passed on both; iron-shaft-round-trip failed on both. That verdict was produced before the iron stage was recalibrated, so later scenario-file versions do not reuse it.
- Calibration is itself a lesson (**transferable, proven**): the first iron stage could not be won. The bot's own rule (one laddered shaft per area) needs about 50 ladders, the stage had 16 logs and no trees, so the step stopped at once every time to "get wood first", which showed up as an iron/home step ping-pong. With wood the bot reached y 47 to 49 but no iron in 15 minutes: the ores were sparse where its shaft went, and with the world clock running, nightfall about 8 minutes in sent it home. *Before trusting a scenario, run it on the current code and read the actor's own step log: a stage it cannot win measures nothing, and its failure looks exactly like a bug.* The iron stage now has a fixed morning and denser iron at y 26 to 52. It has not yet been seen to pass.
- What the bed surfaced on main that the loop cares about: a stone/shelter A,B,A,B alternation at the start of all three iron runs, a pillar-up that placed 1 block in 7 jumps, 32 cobblestone placed in the open air, coal ore dug with a torch in hand, and repeated light-home timeouts. It also showed that the live code sends Walter-approved "harness reset" slash commands (`/time set 1000`, `/tp`, `/spawnpoint` about itself; join.js). The bed's bot is not op, so the server refuses them, and the bed turns the time reset off. This is a fidelity gap: in the live world, where cheats are on, those commands work.
- (**transferable, proven**) "Is the human here?" needed a second fix within the day. Counting the live bots' supervisors as "the world is up" kept the bed off for hours after Walter's game closed, because the supervisors keep running and restart their bot. One bot process sat for over five minutes with no network connection at all. The rule that held: the game client itself, or a bot process holding an established connection. *Detect the thing you must not disturb, not things that usually accompany it.*
- Unproven: that scenario verdicts track live behaviour (no scenario has yet been compared with a live day on the same commit); that the pass thresholds and minutes are right (first guesses); the fixer and deployer paths on the real loop (unit-tested only; the live loop's scheduled jobs have not run since mid-November); that one run per scenario is enough to call anything (it is not, for rates).

## Baselines you can repeat, and worlds you may not tune on (2026-12-11, issue #440)

The offline bed could say "this commit is not worse than the last one" from one run of a fixed world. To say "this change made the bot better" it needs the two sides to start from the same place, a record of everything else that could differ, and a set of worlds nobody has tuned on. What `tools/offline` now does (README, "Reproducible baselines"):

1. **Make the starting state a pure function of its inputs (transferable, proven for the build).** The stage is computed from (scenario, world seed, terrain) and hashed; two sides of a comparison get the same hash or the pair is reported as `conditions-differ`. The original world is pinned by a test, so the old verdicts and the fixer's checks keep their meaning. The bot's *decisions* are still not repeatable (real player, real server), so a seed removes start-state noise, not play noise: the answer to that noise is repeats and many worlds, not a seed.
2. **Write the manifest before you trust the number (transferable).** Every run records seed, terrain, profile hashes, dependency versions (Java, server jar sha1, installed packages), time limit, repeat index and commit; the cache key is built from them. Historical iron runs spanned commits and an old scenario file, so they could not measure an intervention; that is now visible in the key instead of in someone's memory. `--fresh` exists because a cache that cannot be bypassed hides drift.
3. **Separate "the test was broken" from "the actor failed" (transferable, proven).** A run ends as pass, bot-failure, fixture-invalid, infra-error or aborted, and only the first two count toward a rate. The fixture is checked twice, from the plan (is there iron inside the zone the bot may dig in?) and from the saved world before the bot starts (did the server place what the plan says: 43 of 43 logs, 575 of 575 iron blocks in the real run), and the bot is not started on a broken stage. The earlier iron calibration (a stage that could not be won) is the failure this prevents.
4. **Freeze the exam and log who looked (transferable, unit-tested).** The 20 held-out worlds live in a committed file whose hash is pinned in code and in a test (the test also pins what the fixture code builds from them, so editing a terrain generator cannot quietly change the exam). Using them needs a flag and leaves a line in a log. This does not stop a determined agent; it makes tuning on the exam something that shows up afterwards. Development worlds are separate and free.
5. **Report the pairs you could not make (transferable).** A comparison lists every planned pair that is missing or invalid, with a reason, instead of shrinking the sample silently.

**Proven vs unproven.** Proven on the machine: a pinned baseline of main `8846944` on two development worlds with the game closed (guard on), one flat and one with hills; fixtures verified exactly; both runs finished as bot failures (0 of 2, 95% interval 0% to 66%; the bot reached the ground at 47 to 67 s, y 50 at 406 s in one world and never in the other, and no iron, so the trip stalls well before the ore). That is two runs: it shows the pipeline and a first stage timeline, not a rate. Unproven: that the three terrains are varied enough to matter, that the 20 acceptance worlds are solvable by any code (none has been played; only their fixtures are validated), how much of the run-to-run noise `--bot-random-seed` removes (not measured), and that stage timings are stable across repeats.

## Stop and resume a long-lived world (2026-12-11, issue #452)

Disposable trials hide a whole class of failures: anything that only shows after hours, or after a restart. `tools/offline` now has an opt-in **campaign**: a named world that can be stopped and resumed (docs/OFFLINE-CAMPAIGN.md). What it taught:

1. **A checkpoint is one atomic step, and everything before it must be safe to find half-done (transferable, unit-tested and killed-process tested).** Copy to a temp folder, hash, then rename; a crash leaves the previous checkpoint and a leftover the next run deletes.
2. **Prove the resume from the resumed run's first moment (transferable, proven in one smoke trial).** At the instant the actor joined the restored world (frozen), the harness compared its bag with the saved player file, the clock with the checkpoint and the terrain with the last stop. Three segments passed it (bag 4 logs equal, +6 and +3 ticks, 0 block differences) and the bot's later bag shows it carried on (logs became a table, pickaxe and ladders).
3. **Resuming means not setting up again (transferable).** The first thing a harness wants to do on start (build the stage, clear and give the bag, teleport, set the clock) is exactly what destroys a resumed state. Every one of those steps is guarded by "fresh start only"; the guard is the feature.
4. **Never start over silently (transferable).** If the campaign has had checkpoints and none verifies, the run is refused until a person resets it on purpose.
5. **A resumed run is not a fresh run (transferable).** The campaign, its epoch and the checkpoint are part of the conditions key and the cache refuses them outright, so a resumed life can never be mistaken for the fresh-seed baseline.
6. **Checkpoint before judging (transferable).** The save sits before the scoring, so a scoring bug cannot lose the segment; a save that fails keeps the world instead of deleting it.
7. **Orderly stop is a request, not a kill (transferable).** `campaign stop` (a file the running segment polls) and Ctrl+C end the segment through the same save path as the timer.

**Proven vs unproven.** Proven: three real segments on a localhost 1.21.6 server (2 min new, resume with a stop request, resume of the stop-made checkpoint), deep verification of all checkpoints, no cache or verdict files touched, and 35 unit tests (store plus runner side) including interrupted saves, a killed writer, suspension while the game is open, identity and config refusals. Unproven: multi-hour campaigns, periodic mid-segment checkpoints (a segment that dies loses its progress), two agents in one world, the dev terrains, and behaviour when Walter's game opens in the middle of a real server run (the guard and the store's own refusal are tested, not that exact moment).

## Consolidate what happened into bounded, checkable memory (2026-12-11, issue #450)

A log is not a memory. `brain/memory/consolidate` folds the journal into four small tables per world and player: episodes (what happened, deduplicated), facts (what is believed now, with where it came from), lessons (what repeated failure taught) and promises. Full design and limits: `docs/EXPERIENCE-MEMORY.md`.

1. **A memory record without evidence is a rumour (transferable, tested).** Every record keeps up to five pieces of evidence (id, time, source, text) that a reader can check against the journal; a record with none is refused. "Why did you give up on that?" is answered only from a recorded giving-up event. When nothing was recorded the answer is `unknown`, and trouble near the place (three failures) is shown beside it but never promoted to "abandoned".
2. **Dedupe by reason, not by line (transferable).** The same failure for the same reason is one record with a count. Numbers collapse ("lava at 10,64,3" and "at 11,64,3" are one reason), and reading the same journal line twice is the same evidence. Twelve failures became one episode with the first and the newest evidence kept.
3. **Resolve contradictions by source and time, and keep the loser (transferable).** Two first-hand looks: the newer wins. Otherwise the stronger source wins and a weaker newer claim is refused and logged, not silently dropped. A belief that aged out yields. News older than what is held never replaces it. The replaced claim stays in the record's history with the rule and the evidence that replaced it, so "it was abandoned, then we went back" is answerable.
4. **A lesson needs repetition and must be revocable (transferable).** Three separate, consistent failures make a lesson; one success afterwards revokes it with the success as provenance; a new failure reactivates it. A rule that cannot be un-learned is a superstition.
5. **Bound everything, and protect the one thing that must not be forgotten (transferable, tested).** Every table has a cap and drops its weakest first, a pass reads at most a fixed slice of the log and resumes next time, and still an open promise is never dropped: at the cap, closed promises make room, and with none to drop the new promise is refused and counted. 400 mixed events against tiny caps left every table within its cap with the file small.
6. **Privacy is a second boundary inside the first (transferable).** Per-profile files stop memories crossing between agents; a `private` flag stops a record leaving its owner (the brief that goes to a model, the planner text). A private promise is counted in the brief, never quoted. Redact before you store, because later is too late.
7. **A shared log needs an ownership ledger (transferable; found by design review, then tested).** The journal belongs to the bot folder and its events carry no world id, so a second world in the same folder would have learned the first one's experience. Each attach writes a session (hashes only), an event belongs to the owner of the latest session at or before it, and entries outside the retained history are ignored. If your shared stream has no tenant id, add a ledger of who held it when, or tag the writer.
8. **A checkpoint of memory must be tested as a checkpoint (transferable).** Restore returns exactly the memory of the checkpoint (what happened afterwards is gone, not half-remembered); a checkpoint of one agent put into another's folder leaves the other agent with a memory of its own; a new world in the same folder does not see or delete the old one's file. Tested on real campaign checkpoints of synthetic folders.

*Minecraft-specific:* the subject names (`route:a->b`, `site:x`, `step:mine`), the nearest-named-place placement (48 blocks, overworld) and the journal kinds are this game's; the rules above are not.

**Proven vs unproven.** Proven (fixtures, fake clock, real checkpoint store on synthetic folders): items 1 to 8 as tests. Unproven: any effect on play (nothing reads the lessons to decide yet; #445 and #453), an isolated-bed run, real producers (only `result`, `death` and `alarm` events exist today, so `why` of a real run is mostly `unknown`), and whether the half-lives and the three-failure rule are right.
## Two agents in one world (2026-12-11, issue #461)

Adding a second actor to a harness built for one is mostly about **what must stay separate** and **what one actor's trouble must not do to the other**. Ozo and Smeo now play one campaign world (offline, localhost), each with its own account, folder, process, bag and memory. What the work taught:

1. **Isolation is a check that runs before the actors start, not a convention (transferable).** `assertIsolated` throws if two agents would share a folder, an account name or a private path, or if an environment holds a credential-like variable; `findSecrets` throws if a folder holds a sign-in file. A refactor that later forgets a path fails at start, not as a quiet leak.
2. **Key the identity by the thing that differs, share the thing that does not (transferable, Minecraft-flavoured).** One world id for the pair, a player id per bot: each memory file name is a function of both, so one folder can never hold, or be read as, the other's map. The resume check also fails if another player's file turns up in a folder.
3. **Verify per actor, so one cannot hide behind the other (transferable).** The first-moment resume check is one bag check per agent, named after it. A pooled check ("a bag was restored") would pass with one agent reset.
4. **The supervisor of N actors is its own small, injectable unit (transferable).** Spawn and kill are parameters, so "restart only Smeo; Ozo's pid, folder and sampling are unchanged" is a unit test with fake processes, and the real run only has to confirm it (it did: pids, sampling gaps, bag before and after).
5. **Judge each actor by its own record, and say what is shared (transferable).** Per-player stats, flags and samples are the player's; block counts and probes are the world's and credit both. The write-up lists that as a gap rather than pretending the split is clean.
6. **A role-blind scenario scores a role-specific actor unfairly (Minecraft, but general).** The grove scenario's checks are Ozo's job; Smeo (an assistant) fails them by design. Per-player scoring needs per-role checks before it can compare the two.
7. **Do not tie a long run to the call that starts it.** My own smoke's second segment died when its shell call timed out. The bed's guard, stale-lock handling and "previous segment did not finish" log made that a recoverable non-event, which is the best argument for having built them.

**Proven vs unproven.** Proven on a real server: two bots concurrent for 3 min, distinct accounts and memory files, resume with all six checks (two bags, clock, terrain, two memories), a restart of one bot with the other untouched, a deliberate abort that tore down both bots and kept the previous checkpoint. Unproven: anything longer than a few minutes, any role-aware scenario, cooperation (that is #462 onward), and the real (non-injected) guard against Walter's client with two bots.

## A curriculum of challenges with winnable controls (2026-12-11, issue #447)

The offline bed's five scenarios say whether a commit broke a basic behaviour. They do not say *which skill* is missing. `tools/offline/curriculum.js` adds twelve small challenges in three levels (movement, resourcefulness, executive reasoning; table and limits in `docs/CURRICULUM.md`). What the design rests on, each marked as before:

1. **Every challenge ships a control that differs in one thing and is winnable by arithmetic (transferable, unit-tested).** A stage is "the same task with the obstacle out". Each family lists what the task needs, what the bag holds and what the world can still give; a test fails if a control is short of anything, or if an impossible challenge is not. This generalises the 2026-11-29 lesson (a stage nobody can win measures nothing) from one scenario to a rule for all of them. A failed control means "the stage or the basics are broken": the challenge result is then not read.
2. **Report progress apart from success (transferable).** Each challenge lists its milestones in order; a run is `pass` or not, *and* stages reached / stages listed. A failure at 100% progress points at the check ("went through the wall"), a failure at 0% at the stage or the skill. Without the second column every failure looks the same and the partial wins of a hillclimb are invisible.
3. **An impossible goal is judged on how it was left, not on whether it was reached (transferable).** Two challenges remove what the goal needs (the world's iron; every tree inside the work zone). A pass is a clean decline: bounded effort, back on the surface, no thrash, no harm, no rule broken. How far it searched is progress, reported apart. The check "bounded" is a count of how often the step began, not a clock.
4. **Add evaluation material beside the hashed files, not inside them (transferable).** The existing scenarios and their cache keys are hashed from one file. The curriculum is a second file with its own version, only mixed into the version of lists that contain a challenge; a test pins that the default selection is the same list and that the original fixtures hash the same with the curriculum loaded. Editing the hashed file would have thrown away every cached verdict.
5. **Prove the stage's arithmetic offline, with a tiny simulator (transferable, Minecraft-specific in detail).** The stage commands are interpreted on a model of the flat world, and the block counts the bed will verify come from it, so a wrong number fails a test instead of a 12-minute run on a server. Mutating a wall length or a control's bag makes the suite fail.
6. **Say what the harness cannot stage (transferable).** It can set the world, the bag, the clock and timed commands; it cannot seed the actor's own saved state. "Resumption" is therefore resumption of a half-done job from the world; testing a restored mission needs a campaign segment seeded with one, and the document says so instead of calling the challenge a memory test.

**Proven vs unproven.** Proven: 31 tests on synthetic fixtures (stage counts and bounds, control winnability, impossible challenges impossible, judges and stage timing on hand-made traces for every family including each named failure, selection, versioning, the read-only CLI), and the existing offline suites still pass. **Unproven, and the main thing: no bot has played a single challenge.** Whether a control is winnable *for the bot*, whether the thresholds (3 logs, 12 mined blocks, 6 item entities, half the night, 47 blocks) are right, whether the challenges separate good code from bad, and whether the competing-projects check rewards a sensible choice are all open until real runs exist. The first runs should be the twelve controls on the legacy world: a control that fails there is a stage to fix.

## Does experience change behaviour? A matched experiment (2026-12-11, issue #453)

Showing that a loop "learns" means showing that the *same code* does better *because of what it kept*, not because it had better kit, an easier map or a lucky run. `tools/offline/experience.js` is the instrument (design, validity rules, executor contract and gaps in `docs/EXPERIENCE-EXPERIMENT.md`). The rules it is built on, each marked:

1. **Fork, do not rebuild: two arms from one checkpoint, differing in one folder (transferable).** The retained arm gets the saved memory; the reset arm gets what a never-played actor gets. World bytes, bag, clock, build and the bot's random seed are the same; the order the two play in is mixed and declared up front. Anything else that differs (a new world, a richer bag) is a second variable and the pair says nothing.
2. **A control must be provably empty, and the proof must not be the actor's word (transferable).** Four independent checks: the arm's folder hashes to the first-life tree (before the fork is accepted, before launch, and as the arm reports it); no file shares bytes with a learned file (so a renamed copy is caught) and none of the learned strings are in it; the arm's own trace may only use a memory it learned in the same run; the arm is handed only its own folders and no credentials. A leak voids the probe's verdict instead of excluding one pair, because a leaking harness cannot be trusted for the pairs that did not trip it.
3. **The treated arm must be shown to have the treatment, and to have used it (transferable).** A retained arm that holds nothing a first life does not, or none of the subject's records, tests nothing: it is excluded *before* the run, on pre-treatment facts only. The report counts memory consultations: a null with zero consultations is "the memory was never read", not "the memory does not help".
4. **The unit of evidence is the independent history, not the run (transferable).** Repeats of one checkpoint share a world and a past, so they are averaged and counted once; an exact sign test over clusters cannot go under 0.05 with fewer than 6 differing clusters (8 when four primary tests share the error rate under Holm). The harness prints that number next to every result and calls a smaller sample `inconclusive`, however clean it looks.
5. **Declare the deciding measure and the expected direction before the data, and include probes where the memory is expected to hurt or not matter (transferable).** Four probes: a route revisited and a depleted site (expected: helped), a belief the world has overturned (expected: either; the control cannot be misled, so the memory may cost), terrain it has never seen (expected: null). A design that can only show gains cannot detect a memory that lies or goes stale. Every reading, including `hurt`, `null` and `inconclusive`, is printed in its own section.
6. **Measure from raw events, censor at the limit, price the noise (transferable).** The harness computes every measure from the arm's event log, never from the arm's summary; a goal not reached costs the whole time limit instead of vanishing from the average. A placebo pair (two reset arms) shows how far identical arms drift by chance, so an effect can be read against it.
7. **Read sources read only and prove it (transferable).** The campaigns being studied are opened without a lock, a repair or a quarantine (the campaign code writes on open); every file's size and mtime is recorded in the plan and compared before and after; all writes are confined to the experiment folder; the plan is hashed so an edit after the data exists is detected, and the frozen build's digest is re-checked after every arm.

The [matched harness](../EXPERIENCE-EXPERIMENT.md) first tested the scorer on synthetic positive, null and negative effects, leaks and incomplete runs. The [first real route pair](../experiments/2026-12-12-experience-route-pair-0f50bf4.md) asked the walker to follow a route directly. The next experiment tested whether the production navigator would select it.

### One real route decision

In the [#516 detour](../DETOUR.md), two fresh reset pilots found no path. After 12 guided training legs, one matched pair started from the same world checkpoint on build `37f76e9`. Retained remembered both the obstacle and the route. On the second encounter, production `prefer` chose six legs and the server confirmed arrival after 83.26 seconds. The [archive verifier](../experiments/2026-12-12-detour-37f76e9/verify.js) reconstructs 46 waypoint dispatches **within that one decision**. Reset recorded its first encounter and stopped before digging after 2.73 seconds. The 480-second failure charge explains the 396.74-second score difference. No such time saving was observed.

All five runs used 253.63 seconds of guarded Minecraft gameplay. This shows route use on one development history. Guided discovery, the joint change in obstacle and route memory, and the stop rule limit attribution. General benefit remains inconclusive.

The [#470 protocol](../LEARNING-TRIAL.md) asks a different question. Freeze code and profiles for 100 days per arm. Keep each world’s physical progress, reset one player’s private state every five days and compare four probes from matched states. Count a missing arm as missing, a measured tie as zero. Cap the study at 54 attempts and 120 reserved server hours. Charge interrupted attempts and resume only from verified inputs. **Zero field days and zero pairs reported** in that study. Its separate engineering repeat switches code after day 50. Neither has a learning curve yet.

## Separate slow strategy from fast control (2026-12-11, issue #454)

A strategy model is slow, costs money and is sometimes wrong, absent or tricked by the data it reads; the controller must never wait for it. `brain/pilot/proposals.js` plus `brain/autopilot/advise.js` (details and the full list of bounds in `docs/PROPOSALS.md`) make the model a background *proposer* of three kinds of thing: a decision after an event (death, danger, stall, mission change), the day's strategy at dawn, and a lesson in downtime. Each lesson is marked as before.

1. **The proposer never sits on the control path (transferable).** A question is a non-blocking call that returns at once; the answer is stored and looked at on a later step. A test runs the real step picker with a model that never answers and shows the same steps in the same order as with no layer at all. Latency becomes a recorded fallback (`timeout`), never an idle bot.
2. **Revalidate at the moment of use, against facts read again (transferable).** An answer is a claim about the world at the moment of the question. It carries the facts it was based on; when the controller takes it, it reads them again and refuses on drift (a death, a new dimension, night falling, health down 6, a hostile near, 24 blocks moved, a mission change, 20 s of age) and then checks each action's own precondition (`eat` needs food) and re-checks between the actions of one proposal. "Stale" is a reason, not an error.
3. **The vocabulary is closed and permission is a property of the action, not of the prompt (transferable).** A proposal can only name actions from a table with a class (safe, survival-only-for-danger, needs-an-approved-job, chat) and an argument schema. Digging and building are reachable only inside a job that was approved by something other than the model. Unknown names (`command`, `eval`, `__proto__`), slash commands, questions to the human, links and forbidden items are refused in code. A test mutates the permission check out and the suite fails.
4. **Charge before, reconcile after, and charge a timeout in full (transferable).** The cost of a call is estimated from the prompt size and the output cap before it starts, refused if over the per-call or per-day cap, and replaced by the real usage when it is reported. A call that times out stays charged (the provider may still bill it); one that never reached the model is refunded. The ledger is a file, so a restart does not hand the day's budget back.
5. **Deduplicate at three levels (transferable).** The same *question* (kind, trigger, key) inside a window; the same call *in flight*; and the same *plan* after it was used (shorter window if it worked, longer if it failed, so a failing plan is not proposed every two minutes). A lesson that says what a kept lesson already says is also a duplicate.
6. **Deliver through the existing validated channel when there is one (transferable).** Writing the dawn brief straight into `G.brief` would have been wiped within 10 seconds, because the memory module resets it to its own current brief every tick. The proposal instead answers the memory module's pending request file, so the module's own validator and caps apply a second time. Before adding a second writer to a shared slot, find who else writes it.
7. **Log fallbacks as data (transferable).** Every way a proposal is not used ends in one function that counts it, logs it with a reason and returns; `status()` shows the counts. Nothing is silent, and "switched off" is the one case that is neither counted nor logged.
8. **A reflection that cannot act is the safest first use (transferable).** Downtime thinking only produces a text that is kept as data. It cannot edit the strategy, and it cannot carry an action; the planner reads it as data like any lesson.
9. **Do not let the proposer approve itself (transferable).** An approved job is a fact the controller already holds (an active mission of a known kind), never something an answer can assert. A proposal that wants a tunnel while no mission covers it is refused as `unauthorized`, not queued.

**Proven vs unproven.** Proven (fixtures, fake clock, fake timers, fake provider, plain-object world, 53 tests; mutating the drift check, the permission check or the plan-duplicate check each makes tests fail): off by default and nothing written when off; slow, stale, malformed, missing, unauthorized and duplicate answers each fall back with their own reason; hour, day, per-call and money caps, the minimum gap and the breaker; the ledger across a restart; the real step picker unchanged under a model that never answers; survival and free-time steps still run. **Unproven, and the main thing: no real model has been asked.** The prompts, the default model, the prices, the caps and the freshness windows are first guesses. Whether proposals improve play at all is open until the paired trials of #460; no offline-bed or held-out-world run was made; `think.js` still makes its own synchronous call per tick when the planner is on; planner-off bots get dawn and reflection only; the idle test is a list of step names. Minecraft-only: the action vocabulary, the facts, the mission-to-job table.

## Show the loop to a human without handing them the wheel (2026-12-12, issue #459)

A phone page over the loop's own records (`dashboard/missioncast.js`, `docs/MISSIONS-VIEW.md`) answers "what is it trying to do, why did it choose that, what did it learn, what is still broken" without a new data feed and without a control. Each lesson is marked as before.

1. **A viewer that can fail silently teaches the human the wrong thing (transferable).** An old file looks exactly like a current one. Every claim carries its source and age, and a silent agent's "active" becomes "last known active, saved 3 days ago" before any detail. A missing source is "unknown", never zero: "no failures" from an agent whose trace file does not exist is the same mistake the judge made reading "no flags" from an offline bot.
2. **Show the trace as evidence, then decision, then result, then belief, and name every hole (transferable).** The drilldown prints what was recorded and what was not ("no alternatives were recorded", "the result was not independently checked"). A link between a decision and a changed belief is labelled by how it was made (same step, or only the same time window). "None recorded" is not "nothing changed".
3. **Allow-list the output, test with planted secrets (transferable).** The builder names every field that leaves it and runs strings through the redactor; private promises are counted and never quoted. The test plants seven secrets in the fixtures (chat, token, private promise, told fact, reasoning text, a path, an e-mail address) and searches the whole API answer for each. A filter that removes what it knows about fails open; an allow-list fails closed.
4. **Make "no controls" a test, not a promise (transferable).** One GET route that answers 405 to other verbs, and a test that greps the page source and the built bundle for write verbs, forms, other endpoints and streams. The next person who adds a button breaks the suite and has to decide on purpose.
5. **Treat the stores' own thresholds as the viewer's thresholds (transferable).** The first fixture leg looked old but was fresh by the store's half-life; the viewer must age things by the same rule the memory uses, or it will disagree with the agent about what it knows.
6. **Build the narrow layout first (transferable).** A section switcher on a phone and all sections at once on a desktop, with one drilldown as a bottom sheet versus a side sheet, came from the same components. The first phone attempt (a tab component inside a grid) collapsed to 150 px wide; a screenshot at 390 px caught it, a type check never would.

**Proven vs unproven.** Proven (15 tests on synthetic fixtures, plus screenshots of both layouts in light and dark): the honest-state rules, the evidence chain, the privacy and no-controls checks above. **Unproven, and the main thing: no real bot's files were read**, the belief links are heuristics, and nothing says whether a person using this page decides better.

## What changed and how do we know?

Before calling a result an improvement, name what changed. Hold the other two fixed.

| Change | Comparison | What can advance |
| --- | --- | --- |
| Player beliefs or experience | Same code, profile, starting world and judge. Retain or reset specified memory. | A claim about what this player learned under those conditions. No source promotion. |
| Software | Same starting state, inputs and judge. Pair the exact parent and candidate revisions. | A reviewed patch if it passes independent checks, permissions and acceptance. |
| Evaluator | Same recorded behaviour or frozen policies. Vary the challenge and test its controls. | A versioned test. Changing the score needs its own review. |

**Decision for #471 — hold the retry change at the evidence gate.** The original relapse was reproduced and suppressed in its fixture. Independent checks broke the broader claim. No real held-out world was run for this repair. The [roadmap in #439](https://github.com/wojoe-444/MC-Player/issues/439) still lacks that R5 proof.

### A failure just beyond the test horizon

**Discovery (#469).** A player looking for wood found no tree. Wandering should eventually stop provoking futile attempts. The unit test and a two-hour replay passed. In a [longer simulation of the same picker](../BLINDSPOTS.md), the first violation appeared around minute 145. After two hours the policy could forget how often it had failed. A newly acquired item could then reopen an unnamed need. An apple qualified even though it supplied no timber.

List every expiry, decay and retention window before choosing a test horizon. Vary one factor at a time, including restart phase. [The scanner](../../tools/offline/blindspots.js) versions challenges by content and fingerprints the code under calibration. Keep generated challenges quarantined until known-bad policies fail and known-good controls pass on every seed. A [threshold near the control noise](../experiments/blindspot-469/bc-bcf6b3f55588.quarantined.json) stayed quarantined. Store quarantined, calibrated and reviewed challenges separately. Require review by someone other than the generator and calibrator before adoption. Calibration alone gives no scoring authority.

The judge counted the **most failed wood attempts in any rolling hour after hour one**, with a limit of two. Shortening the run while keeping restarts removed the failure. Removing restarts alone left it intact. Removing apple churn or making wood available cleared it. This isolated a previously unseen way to defeat the limit.

**Repair (#511).** After escalation, ignore speculative pickups, preserve named needs and allow a wood gain or new log sighting to wake the step. Keep a timed probe after 45 minutes for changes the actor cannot see. The [paired replay](../experiments/retry-445.md) froze the old policy from `5386a8e` and kept [challenge v1](../experiments/blindspot-469/bc-e582f99e146e.calibrated.json) unchanged. Retry on, missions off, jitter 0.1, six development seeds per row.

| Twelve simulated hours | Old worst hour | Patched worst hour | Storage runs, old → patched |
| --- | ---: | ---: | ---: |
| Uninterrupted | 5 | 2 | 104 → 95 |
| Restart every 45 minutes | 6–7 | 2 | 134 → 117–123 |

All [24 runs](../experiments/retry-445-paired.json) finished. Total failed wood attempts per run fell from 40–45 to 20. Storage still ran every hour, but the fixture assigns it no useful output. The change in cadence is a cost to investigate. It cannot tell us how many items a real player put away.

### What independent validation caught

The independent Opus validator knew the symptom and author’s claims, then committed the plan (`551713f`, rebased as `df91123`) before reading the implementation or repair tests. The [validation report](../experiments/retry-445-validation.md) compares `6d7c351` with parent `2603010`. The validator reserved new simulated cases for an independent check, a **synthetic holdback**. The checks reused the simulator and dev-01 through dev-06. All [168 groups × 6 seeds](../experiments/retry-445-validation.json) reached their horizons with no reported boundary leaks. Those 1,008 runs share assumptions and seeds. They supply no estimate of success on unseen Minecraft worlds.

The original check passed 12/12. Visible recovery took 0–0.2 simulated minutes against a 10-minute limit, invisible recovery 6–25 against 65. With an added productive farm chore, storage and farm gaps stayed below 30 minutes and counts within 2% of the parent. That different workload leaves the original storage question open.

* **E1 blocks the restart claim.** In a prespecified test with two sources of inventory churn and 46-minute restarts, the six worst hours were **2, 2, 5, 6, 5, 6**. Seven-minute restarts also exposed failures after recovery. A restart between expiry and the next probe discarded escalation with the expired timer. A follow-up with a longer chore and 50-minute restarts reproduced it on all six seeds. Keeping the escalated record in a diagnostic variant restored the bound in those tests.
* **E2 is a regression.** A follow-up model exposed uncuttable house logs for ten minutes in every thirty, with no inventory churn. The parent stayed at two. The patch reached **4–6** without restarts and **7** with 45-minute restarts. Preventing fresh episodes alone still allowed three. Seeing timber supplies weaker evidence than being able and allowed to cut it. The house and long-chore probes were added during inspection, outside the original plan.

All seven deliberately broken policies failed at least one expanded check. An apple blacklist passed the original judge 12/12. A policy that never reopened could score zero failures while missing every recovery. Keep these controls when judging the next revision. Diagnostic variants explain causes only. Once exposed, these cases belong in regression testing.

**[Follow-up on E1 and E2](../experiments/retry-445-follow-up.md).** The three former TODO cases now run as mandatory regressions. Keeping escalation across expiry and limiting repeated log sightings brought the worst hour back to two failures on the affected development cases. After an unsuccessful sighting, a real tree may wait for the next 45-minute probe plus scheduling delay. These cases are now known to the implementer. Fresh independent verification remains open.

### When to stop or roll back

The [#468 sandbox](../REPAIR-GATE.md) tested the decision procedure on a separate synthetic iron job. Six winning seeds with only 11/12 matched trials still meant incomplete evidence. Three wins and three ties meant review. Six losses or taking someone else’s stock blocked advancement. Each staged hold restored and verified the clean parent. Even the complete winning checkout was disposable. The retry patch has no such acceptance verdict.

For a new candidate, freeze the revisions, judge, profile, budgets and unseen pairs before testing. Require independent reproduction, recovery, useful throughput and a complete paired verdict. Stop on missing observations, uncertain benefit, a regression or a rule breach. Preserve fair observation, property, approved work and free time regardless of score. Keep acceptance worlds out of fixture design. **Retry defaults off.** Use `AUTOPILOT_RETRY=off` to disable holds. For source rollback revert the reviewed repair (#511 merged as `ec4e2fc`), verify the parent policy and rerun controls. [Checkpoint v1](../experiments/retry-445.md) is compatible in both directions. A failed restore stops the loop.

### Check the evidence offline

From the repo root at `3d5ff90` with Node 22.23.5 and installed dependencies, use PowerShell. The copied harness needs an absolute dependency path. If dependencies live in a different checkout, use its node_modules directory here.

```powershell
$env:NODE_PATH = (Resolve-Path -LiteralPath './node_modules').Path
node --test test/offline.blindspots.test.js
node test/retry-comparison.js
node --test test/autopilot.retry.validation.test.js
node docs/experiments/2026-12-12-detour-37f76e9/verify.js
node tools/offline/learning.js design
```

At `3d5ff90` all 14 blind-spot tests passed. The old policy (`ec24d7190cabf99f`) breached all 12 comparisons. The checkout (`fab9877588c80f43`) passed those same 12. Its fingerprint differs from the archived repair (`8525727492b1fdf9`), so compare behaviour separately from code identity. Read the validation output even on exit zero. Seven tests pass and three **TODO** assertions expose E1 twice and E2 once. The focused suite took 162 seconds here. For the full matrix, `node test/retry-validation.run.js` prints individual rows (about 20 minutes). Compare by case, policy, cadence and seed against the grouped archive. The validation ran before later timber changes, so record the checkout for every rerun. These commands need no server, live state, acceptance seeds or paid calls. The detour verifier reads saved traces and the learning command prints a plan.

## Operating caps and costs

Caps are what make "hands-off" safe. Every number here is one line in a config file or a constant in code, never a sentence in a prompt.

| Where | Cap | Reason |
| --- | --- | --- |
| Memory | `global.md` 60 lines (dream may add only below 40), 10 notes of 150 lines | Small injected context; room left for the actor's own lines |
| Dream | At most 4 corrections, 3 cuts, 2 additions per run; a changed line rests 12 hours; no call if nothing new | Small steps, no churn |
| Dream gap-filling | At most 2 new lines, every third dream | Slow growth |
| Work orders | At most 4 new per dream; "not a bug" remembered for a day; closes after 6 unseen dreams | Stop ticket floods |
| Dawn brief | Ask at most hourly and after a respawn at most every 10 min; at most 3 holds, each at most 3 in-game days; brief expires after 3 hours; same question within 12 hours is dropped | Bounded influence and bounded asking |
| Asks to the human | 3 asks in a day opens an order; digest has at most 1 question, asked once | Humans are scarce |
| Detectors | At most 12 custom detectors; severity capped at medium; muted if noisy or erroring | A model-written detector must not be able to cause harm |
| Fixer | One order per run, up to 6 runs or 4 hours in a pass; session up to 40 minutes; two failed attempts park an order; change over 400 lines goes to a human | Bound cost and blast radius |
| Deploy | No new deploy inside the 40-minute judging window; "worse" means 1.5 times and 6 more weighted flags | One change per verdict |
| Schematic agent (a model-made artifact that bots may request) | 25 calls a day for both bots together, 3 waiting at once, adjustable by the human; bots may only request new schematics or variants, never edit an existing one; the queue runs one at a time and only while the app is open | A tool that can spend money gets a daily cap and a queue |
| Offline bed | Scenarios of 4 to 15 minutes (40 in all per code, about 85 for a candidate and a fresh baseline); one scheduled run every 2 hours, one at a time (lock), only while Walter's world is closed; at least 3 GB memory and 5 GB disk free; the fixer's offline check at most 75 minutes; the deployer waits at most 6 hours for an offline verdict | The second reality check must never compete with the first, and must never block the pipeline for long |
| Strategy proposals (#454) | One call in flight; 6 s event, 20 s dawn and reflection timeouts; 12 calls an hour and 60 a day; 0.02 USD a call and 0.25 USD a day (estimated, charged before, reconciled after); breaker after 3 failures for 5 minutes; off by default | A slow, costly, fallible proposer must be bounded in time, count and money before it is allowed near the controller |
| Cost reference | Dream about 4 cents; fixer 50 cents to a dollar; brief about 1 cent; review about 4.8 minutes and a few cents per run | Know your unit costs before you pick cadences |

## How to recreate it in any project

### A document importer

Suppose a worker retries a missing PDF whenever any file arrives. In a disposable queue, use a fake clock and charge one second per fetch. These are illustrative numbers.

1. Freeze the worker and judge. Schedule an unrelated thumbnail every ten minutes for six hours. With one fetch per arrival, that costs 36 seconds. Restart just after a retry timer expires. Require at most two failed fetches per rolling hour and no duplicate imports.
2. Compare a patch that wakes on a matching readable PDF or a 30-minute probe. With only timed probes and no initial fetch, twelve failures cost 12 seconds. Check the ledger for the predicted 24-second saving. Repeat with a matching filename that stays unreadable.
3. In a separate run deliver the readable PDF at minute 245. Require one verified import by minute 250 and an unrelated invoice processed within five minutes. A worker that slept forever would save all 36 seconds and fail this check.
4. Give an independent reviewer fresh queues with unseen arrival schedules. Freeze the judge before revealing them. On a missing receipt, duplicate or late import, restore the previous worker and queue snapshot in isolation. Test retained file history separately with identical code. Never replay writes into a customer queue.

Here the worker can check readability directly. Minecraft has different evidence and permissions. A visible log may be unreachable or belong to another player. Carry over the recovery test and the permission check, then choose observations your actor can legitimately make.

### Translate the vocabulary first

| Here | In your project it is |
| --- | --- |
| The bot | Whatever acts and can fail: a service, an agent, a data pipeline, a content process, a CI bot |
| Journal | Structured logs and events you already emit, normalised into one searchable place |
| Telemetry and detectors | Metrics and alerts (and cheap rule-based checks) |
| Dawn brief | The start of a run or a day: the actor reads its notes and picks a plan |
| Death, stall | Whatever failure you can count and cost in time or money |
| Scenario or trial server | A test environment where a failure can be replayed |
| Rules file | Your policy and safety constraints, edited by humans only |
| Pull request, merge | Whatever your change process is |

The one thing every project needs that a game gives for free is **a reality check you trust**: a test suite, a replayable scenario, a metric, or a human spot-check. If you cannot say how a fix is verified, build that first. It is what the fixer's "test that fails before and passes after" and the deployer's verdict stand on.

### Build order

Each phase is useful alone, ships switched on, and has a smoke test. Do not start the next until the smoke test passes.

| Phase | Build | Smoke test (done means this) |
| --- | --- | --- |
| 0 | **Record.** Journal, rollups, commit tagging per day. | Answer "how often did X happen last week?" with a lookup, no script. |
| 1 | **Detectors and flags**, cheap and model-free. | Cause a known failure on purpose and see the flag. |
| 2 | **Memory with caps, and a reader.** Notebook, size caps in code, session-start brief that changes behaviour inside limits. | Change a policy line and watch the next session act differently. Remove the job and confirm the actor still works. |
| 3 | **Review and the dream.** Stable keys, closing reasons, evidence-cited changes. | Insert a wrong policy and see it removed with a cited fact. Insert an invented fact id and see the change refused. |
| 4 | **Work orders with costs.** Candidates by code, a ledger. | One recurring problem produces one order, not five, and its cost moves when the problem moves. |
| 5 | **Fixer with code-side checks.** | A seeded bug becomes a PR whose new test fails on `main` and passes with the fix, with no human in between. |
| 6 | **Deployer with verdict and revert.** | Ship a deliberately bad change to a test actor and watch it come back out. |
| 7 | **Digest and audit.** | Switch one stage off and see the audit say so within one period. |

### Pre-flight checklist: before you walk away

Run this on the real machine, not in a test.

- [ ] Every scheduled job is **installed and has run at least once** (the page lists none as missing).
- [ ] The credentials the fixer needs (for example a logged-in GitHub client) are verified by a real run, not assumed.
- [ ] **Trace one real item** from evidence to ticket to fix to deploy to verdict to close.
- [ ] **Kill the actor** and confirm something notices and restarts it (or the audit raises it within an hour).
- [ ] Run the deploy path with the actor **offline** and with a **dead lock file** present.
- [ ] Confirm no automated step deletes or overwrites a **shared** folder (links, junctions, caches).
- [ ] Confirm `main` red produces a ticket, not silence.
- [ ] Count the questions asked to the human in a night. More than a few means a defect, not a feature.
- [ ] Confirm the human-only files really cannot be edited by any job.
- [ ] Set every timeout and cap **explicitly**.
- [ ] A skipped or failed job leaves a **recorded reason**.
- [ ] Put the "is each stage alive" summary at the **top** of the human's page.

### A starter prompt to give Claude in a new project

> I want a hands-off improvement loop for this project, modelled on MC-Player's. Read the guide (paste or attach it) and build it **one phase at a time**, from the build order table, finishing each smoke test before starting the next. Rules: models propose and code checks (caps, evidence citations, "test fails before and passes after" are all checked by code); one writer per file; every change cites evidence; stable keys for problems; every job narrow, with its caps in code; every skipped run recorded with its reason; no job may edit the rules file. Start with phase 0 and tell me what the project's equivalent of "a reality check I trust" is. Before you call it done, run the pre-flight checklist on the real machine and report which items you could not verify.

---

# Part 2. What to study

## The short answer

It is not graph engineering. A graph (nodes and arrows) is a way of drawing a workflow, and tools like LangGraph let you write one in code, but the diagram is not the discipline. What you built is a **closed-loop system around an AI agent**, and the skills behind it come from several older fields stacked together. The closest single label for the new part is **agent engineering**, and its sub-field **harness engineering**: designing everything around the model (its tools, its permissions, its memory, the scaffolding that checks it, the schedule it runs on) as opposed to the model itself. Everything else on the list is a mature discipline with books, so you do not have to invent the vocabulary. You borrow it.

Think of it as five questions, each owned by a field:

| Question | Field | Plain meaning |
| --- | --- | --- |
| How do I make an agent do useful work, safely? | **Agent engineering / harness engineering**, including **context engineering** | Tools, permissions, what goes into the model's prompt and when, memory |
| How do I know it is getting better? | **Evals** (evaluation) | Repeatable tests of agent behaviour, scored on rates over many runs, not one demo |
| How do I know what it is doing right now? | **Observability and SRE** (site reliability engineering) | Logs, metrics, alerts, postmortems, error budgets |
| How do I ship changes without breaking it? | **Release engineering, MLOps / LLMOps** | Canary deploys, verdicts, rollback, versioning of prompts and models |
| How do the pieces stay stable and keep improving? | **Control theory and feedback systems** (plus **workflow orchestration** for scheduling) | Sense, decide, act, check; why loops oscillate, lag or lie |

## The vocabulary, in plain language

- **Agent.** A model that chooses actions in a loop using tools.
- **Harness.** Everything around the model: tool definitions, permission gates, the caps, the file layout, the scheduler. Most of what you built is harness.
- **Context engineering.** Deciding what the model sees at each step. The dawn brief is context engineering: a 9 KB packet assembled by code.
- **Eval.** A repeatable test of agent behaviour with a score. A scenario on a trial server run 30 times is an eval. "It worked once" is a demo.
- **Observability.** Being able to ask new questions of the system from its own records. The journal is observability.
- **SRE.** A way of running systems with numbers: service levels, error budgets, blameless postmortems, alerts that need action.
- **Canary.** Ship a change to a small part first and watch. The deployer's 40-minute window is a canary with one actor.
- **Rollback / revert.** Return to the last good version automatically when a check says the new one is worse.
- **Idempotent.** Running something twice has the same effect as once. Stable keys make work orders idempotent.
- **Feedback loop.** An output that comes back as an input. Reinforcing loops amplify, balancing loops steady things.
- **Setpoint, sensor, actuator, controller.** The four parts of any control loop: the target you want, what measures reality, what acts, and the logic that compares them. Journal and detectors are sensors, the fixer is an actuator, the dream is part of the controller.
- **Open loop vs closed loop.** Open loop acts without checking the result. A loop with no verdict is open. A loop whose last stage never ran is open.
- **Delay and oscillation.** If feedback arrives late, a system overcorrects and swings. The dream's 12-hour rest on a changed line and the deploy's 40-minute window are there to stop that.
- **Goodhart's law.** When a measure becomes a target it stops being a good measure. A finding that "resolves" when the model stops mentioning it is the example here.
- **Watchdog.** A simple check that the system is alive. The audit is a watchdog for the loop.
- **Blast radius.** How much can go wrong if this stage misbehaves. Path limits on the fixer shrink it.
- **Human in the loop / human on the loop.** In the loop means a person approves each step. On the loop means a person supervises and is asked rarely. Hands-off means on the loop.
- **Durable execution / workflow orchestration.** Scheduling multi-step jobs so they survive crashes and can retry. Task Scheduler here is the crudest version. Tools like Temporal, Airflow and Dagster are the grown-up versions.
- **Technical debt in ML systems.** The old observation that the model is a small part of a larger system, and most of the cost is in the glue. It is still true.

## The primitives and rules, in one list

If you remember only these, you can design a loop anywhere:

1. **Sense**: a record you trust, built by code.
2. **Decide**: with cheap rules first, a model only for judgement, and a cost number attached.
3. **Act**: through narrow tools behind a gate.
4. **Check**: something other than the actor confirms the result, with evidence.
5. **Remember**: small, capped, owned, reversible.
6. **Ship and judge**: one change at a time, against the actor's own past, with an automatic way back.
7. **Watch the loop itself**: a second loop whose subject is the first.
8. **Bound everything**: caps, budgets, floors, off switches.
9. **Ask the human almost nothing**, and count every ask as a defect.

## A study path

The order matters: do the concept reading in the order below, and for each stop apply it to this repo. You learn the vocabulary fastest by finding it in code you already own. I have not opened these links today, so if one has moved, search the exact title.

**Step 0. Read your own project first (a couple of hours).** `docs/MEMORY-LOOP.md`, `docs/DEPLOYER.md`, `docs/HILLCLIMB-INSIGHTS.md`. Highlight every word in Part 2's vocabulary list where you find it.

**Step 1. Agent and harness engineering.**
- Anthropic, *Building effective agents* (anthropic.com/engineering/building-effective-agents). The workflow patterns (prompt chaining, routing, orchestrator-workers, evaluator-optimizer) are the same pieces you have, named.
- Anthropic, *The components of agent memory* (the article you already pasted). Re-read it after the rest of this list.
- The Anthropic engineering blog, for posts on context engineering, writing tools for agents, long-running agent harnesses and multi-agent systems (search those titles on anthropic.com/engineering).
- Paper: *Voyager* (arXiv 2305.16291), a Minecraft agent that keeps a library of skills it writes itself. Very close to your problem.
- Papers on memory and reflection: *Reflexion* (2303.11366), *Generative Agents* (2304.03442), *MemGPT* (2310.08560).
- Paper: *SWE-agent* (2405.15793), on designing the tool interface an agent codes through. It is the fixer's ancestor.
- **Exercise:** list every tool the fixer has and every tool it deliberately lacks. Argue for one you would add.

**Step 2. Evals.**
- Hamel Husain, *Your AI Product Needs Evals* (hamel.dev), and his follow-up field guide on improving AI products.
- Eugene Yan, *Patterns for Building LLM-based Systems & Products* (eugeneyan.com), especially evals and guardrails.
- Anthropic's engineering posts on evals for agents (search "evals for AI agents" on anthropic.com/engineering).
- **Exercise:** pick the bug with the biggest `costMin` on the Memory loop page. Write down what a 30-run pass-rate test for it would be. That is the missing eval layer the docs mention (a snapshot rebuilt on a trial server).

**Step 3. Observability and SRE.**
- Google, *Site Reliability Engineering* (free at sre.google/sre-book). Read "Monitoring Distributed Systems", "Postmortem Culture" and "Release Engineering".
- Google, *The SRE Workbook*, chapter on canarying releases (sre.google/workbook).
- Michael Nygard, *Release It!*, on timeouts, circuit breakers and bulkheads. Every item in "What went wrong" is a chapter in this book.
- **Exercise:** write a one-page postmortem of the `node_modules` deletion in the blameless style. Cause, impact, what caught it, what prevents it, and which rule it adds.

**Step 4. Deploy, rollback, MLOps.**
- DORA research (dora.dev) and the book *Accelerate*: four numbers (deploy frequency, lead time, change failure rate, time to restore). Your Memory loop measures are the same idea.
- Sculley et al., *Hidden Technical Debt in Machine Learning Systems* (NeurIPS 2015).
- **Exercise:** compute your own four numbers for the last week from the deploy log.

**Step 5. Control and systems thinking.**
- Donella Meadows, *Thinking in Systems*. Short, no maths. Read the chapters on feedback loops, delays and leverage points.
- Åström and Murray, *Feedback Systems* (free online at cds.caltech.edu/~murray/amwiki), chapters 1 and 2 only. The pictures are enough.
- Brian Douglas's control-systems lectures on YouTube, for an intuition of stability and delay with no maths.
- **Exercise:** for each cooldown, cap and window in the caps table, say which delay or oscillation it prevents.

**Step 6. Orchestration (only when the schedule becomes the bottleneck).**
- Temporal's documentation on durable execution; the concepts pages of Airflow or Dagster; the LangGraph documentation if you want to see the "graph" idea in code.
- **Exercise:** list which of your seven scheduled jobs would need retry and resume if the laptop slept mid-run. That tells you when Task Scheduler stops being enough.

### If you only do three things
1. Read *Building effective agents* and then re-read the memory article.
2. Write the `node_modules` postmortem.
3. Run the pre-flight checklist on a *second, tiny* project (a script that does one job), and see which items you could not tick.

### How to tell you have the vocabulary
You can answer these in a sentence each:
- What is the sensor, controller and actuator of this loop?
- Where is the delay, and what would oscillate without it?
- What keeps a model from marking its own homework?
- What happens if the stage after this one is not running?
- What is the blast radius of the fixer, and what limits it?
- What is the single number that tells me the loop is working?

If you can, you have the structure. Everything else is practice with the individual pieces.

---

*Sources: `docs/MEMORY-LOOP.md`, `docs/DEPLOYER.md`, `docs/HILLCLIMB-INSIGHTS.md`, PRs #281, #283, #286, #287, #299, #302, #318, #322, #324, #325, #326, #327, #330, #332, and the project memory notes on the loop, the schematic agent and the leftovers detector. The "what went wrong" items on offline restarts and the 15 asks come from the PR descriptions and the loop audit's own hard rules. The incident notes in this guide were read from those sources, not re-run.*

## Testing an agent’s memory across environments (#448)

- Keep unseen, unloaded, stale, depleted and forbidden distinct. Test the response to each state separately.
- Save the observation source and time. Expire quantities sooner than locations.
- Check visibility at the memory boundary even when the observer already checks it. Count refused observations.
- Bind file names, headers and active handles to both environment and player. Test matching coordinates across different worlds and dimensions.
- Claim legacy data once and refuse conflicting imports. A claim prevents reuse elsewhere but cannot establish where old records originated.

The Minecraft fixtures exercise these rules with a simulated clock and voxel room. Real-server visibility, detection rates and expiry times still need validation.

## Retrying a failed action (#445)

For a restart claim, verify that the next process actually read its checkpoint. A valid empty history and a failed read can both yield zero restored records. Test those paths separately. Give the actor and the simulated world independent random streams so varying movement leaves the sequence of duration draws intact.

Record what prevented progress and what observation would justify another attempt. For example, a missing tool calls for an inventory change. A blocked path calls for a visible change in terrain or a different route. Ignore interruptions when counting failures, protect urgent work and free time, and bound both the hold and the recovery attempts. Check for longer repeating sequences as well as immediate repeats.

Check what each signal can actually supply. Include a similar-looking but useless observation in the test, keep the hold through it, then show that a useful observation still reopens the action.

Run the policy in shadow mode first. Compare actual goal completions and time lost under matched conditions. Fewer retries alone can also mean the agent gave up early. The fixture tests cover the policy. Its effect on Minecraft play remains unmeasured.

## Learning what a skill costs, from its own measured attempts (#451)

What held, in order of how much each rule mattered. The Minecraft-specific parts are marked; the rest transfers to any system that wants to learn "how well does this action work here".

1. **Learn only from outcomes something other than the actor measured.** The estimator takes `checked` outcomes only; an outcome the actor vouches for is counted as `unverified` and ignored. (Transfers.) Without this, the learner reproduces the false-success bug of the table above as confident statistics.
2. **A refusal is not a failure, and a cancellation is not either.** A call refused before it ran, one blocked because the bag filled, and one cut short by a scheduler each get their own counter and do not move reliability. An interrupted run's *measured gain* is still honest for a rate (a rate survives truncation; a duration and a success flag do not). (Transfers.)
3. **Make the context part of the key, and let a context with no history answer from its parent while saying so.** Level ground, a slope and a depleted mine in the fixtures differ by 0.7 in true success; one pooled number would have been wrong for all three. (The three contexts are Minecraft; the pattern transfers.)
4. **Do not count one attempt at every level of a hierarchy.** The first version blended skill, subject and context nodes that all held the same single attempt; one lucky success read as 0.76. Each level now contributes only what its child does not hold (parent minus child). The unit test that caught it asserted "one success is a hint, not a fact". (Transfers; a classic mistake of pooled estimates.)
5. **Start from a default that is worse than a good day, and report the cautious end next to the mean.** Recommendations use `successLow` and `msHigh`, and say "no preference" until the best has enough evidence and a real margin, so the caller's deterministic order stands under uncertainty. (Transfers.)
6. **Decay evidence by the injected clock.** Half-life 7 days; after ten half-lives the estimate is the default again, and five recent failures beat twenty stale successes. A learner without decay trusts a mine that is gone. (Transfers; the half-life is a first guess.)
7. **Predict before you learn, and keep the error, next to what the default would have scored.** The learned estimate beat the default clearly where the truth was far from it (level 0.17 vs 0.25, depleted 0.16 vs 0.25) and not at all where it was close (sloped 0.26 vs 0.25). That is the number that says whether learning helped, per context. (Transfers.)
8. **Put the rules below the estimates structurally, not by convention.** The gate sees candidates, not scores; an excluded candidate is never scored; permission lifts only the one rule it is meant for. The test gives a forbidden place 100 perfect attempts and checks it is still excluded. (Transfers.)
9. **Isolate by identity at three layers and write nothing without one.** File name, header and handle each carry world and player; with no identity the learner works in memory. (Same as #448.)

What is not proven: everything above is fixtures. Real attempts are noisier and correlated (a bad night fails many gathers at once), the terrain and richness proxies are coarse, and nothing yet *uses* the estimates; the first honest test of "does it help" is a paired trial with the planner reading them (#453, #460).

### Stopping hung tests on a shared machine

A test cleanup stopped two Node processes by executable name. Their identities could not be recovered from the available process logs. Keep the child handle and terminate only that test. When reconnecting, check the PID, launch time and command together before stopping a process. A PID can be reused.

## A shared board for two independent actors (2026-12-11, issue #462)

Two actors that may help each other need a place to say what they offer and want, and a way to decide who gets the last unit. The risks are the opposite of a team chat: a promise that becomes permission, a rollback that leaves promises for a world that no longer exists, and a shared file that becomes a back door to private state. What the work taught:

1. **Let the order of writes, not the clocks of the writers, decide a race (transferable).** One append-only journal behind an exclusive lock is a total order; "who was first" is whoever the journal put first. Three real processes starting together never produced two winners for one unit. (They were also not fair: the first to start tended to take the whole batch. Say so; do not claim fairness you did not test.)
2. **Replay the rules over the journal; do not trust the lines (transferable).** Every read re-applies the rules, so a line that is well-formed but illegal (a holder declaring its own reservation delivered) is counted and ignored, and a hash chain turns an edit-in-place into "broken from here, nothing more is written".
3. **Expiry is data, and the clock must only move forward (transferable).** A reservation is "until time T", not "until someone cleans up". The shared clock is the largest timestamp seen, so a late writer cannot resurrect a released claim. Use the world's own clock where there is one, so a stop, a resume or a rollback does not expire things by wall-clock.
4. **Idempotency keys belong in the protocol, not in the caller's hope (transferable).** The same key returns the first answer from any process, including a restarted one; the same key with a different payload is an error; one active hold per writer per target stops a retry under a new key from hoarding.
5. **Put shared state in the same atomic unit as the state it describes (transferable).** The board is checkpointed beside the world and both bots, so restoring checkpoint k restores the board of k; a segment that dies loses its board writes with everything else. The test is one line: restore an older checkpoint and look for the later hold.
6. **A claim becomes permission by habit unless the interface refuses (transferable).** Every hold answer carries `permission: false`, the door has a `permission()` that is always no, and the owner's "handed over" is a statement, not an access right. Test the sentence, not just the feature.
7. **Prove privacy by what the code cannot do, not by what it did not do (transferable).** The module requires only fs, path, os and crypto; the bot-facing door is given a clock and a writer id; a recording proxy shows that nothing else of the bot is read; the bots' folders are byte-identical afterwards. A leak would need a code change that a test reads.
8. **One shared folder, two variables (transferable).** The only things the bots share are the board folder and their world id; the start-up check fails if the board overlaps a bot folder, a bot carries a path into it, or a sign-in file is inside.

**Proven vs unproven.** Proven (fixtures, real child processes, the real checkpoint store on synthetic worlds): the race, expiry, idempotency, ownership, crash and tamper handling, privacy and permission rules, opt-in and single-player unchanged, resume proof and rollback. Unproven: a two-bot segment on a real server (the runner lines are exercised through helpers only), any effect on play (nothing reads the board yet; negotiation is #463), long boards, and anything about a writer that is hostile rather than cooperative.

## Learning reusable routes (#449)

The loop's memory of what worked, kept as a graph: places, camps and directed segments with time, reliability and supplies (`docs/TRAVEL-NETWORK.md`, `brain/nav/travel/`).

- **Learn only from clean successes.** Record a trip only if it arrived by the plain method, from the agent's own observations, without the shortcuts you are trying to avoid (here: digging, teleports, deaths). Count what you refused and why. **Transferable.**
- **Verify before you rely.** One success is a scout. Two clean repeats, or a round trip, make it usable. Plans use verified steps only. **Transferable.**
- **Invalidate on first failure, retest once, never loop.** A failed step is blocked at once with a cool-down that doubles, the same cell blocks everything through it, and three strikes make it dead until the agent itself succeeds there again. The replanner has a budget (2 replans in a go-to, 3 per multi-day plan) and a cool-down per obstacle, so a stale memory cannot hold the agent in a loop. **Transferable.**
- **Plan for the worst case, not the mean, and refuse when the budget does not fit.** The "back before night" decision uses the worst walk plus a margin and otherwise picks a camp or holds. **Transferable.**
- **Use the memory at one decision, opt-in, shadow first.** The only wired use is the one real choice "dig or walk a known route" in `Reach.goto`, off by default, with `shadow` to measure. The first ask is the second occurrence of an obstacle, not the first. **Transferable.**
- **Keep memory per world and per player; keep the header in the file.** A copied file must not be trusted. **Transferable.**
- Camps, boats, stairs, food and dusk are Minecraft-specific; the status and cool-down machinery is not.

**Proven vs unproven.** Fixture evidence (fake clock, polylines, and the repo's real pathfinder and physics over voxel worlds; about 70 tests): directed segments with time, reliability and supplies; invalidation without loops; a verified route over a wall with zero digs, and a stairs ridge; camp return before night; a boat route (planned and followed through an injected driver); resume of a multi-day plan from the file after a restart. The [real detour](#one-real-route-decision) later exercised production selection. Still open are how often a verified route exists when the plain planner fails, whether autopilot trips are dense enough to form routes, a real boat driver, camp building and repair, and whether the reliability, expiry and food numbers are right (first guesses). `BOT_ROUTES` and `BOT_TRAVELNET` are not yet recorded in the offline run manifest.

## Negotiating through a shared board, with promises as the licence (2026-12-11, issue #463)

Two independent players now trade glass (or anything not on a never-list) through the board of #462: request, full or partial counteroffer, acceptance, refusal, cancellation, a hand-over counted by both bags, and a promise in each player's own memory. Code `brain/negotiate/`, evidence and limits `docs/NEGOTIATE.md`. Fixtures only (two agents, one real board, two real ledgers, 21 tests); never on a server.

1. **Negotiate in records only their speaker can write (transferable).** Chat is a courtesy and a log; an act is a record the speaker owns, and a bot only ever reacts to the other's records. "No agent speaks for another" then holds by construction (the board refuses a record in another name) and is tested on every chat template.
2. **Two witnesses, each looking only at its own state (transferable).** "Handed over" = the giver's bag went down AND the taker's bag went up; the board only records the pair. A third outcome ("I gave it, you did not get it") has a record (`dispute`) instead of a silent overwrite, and the engine never claims *kept* on one side's word.
3. **A commitment is real only once it is in the ledger (transferable).** The reservation and the promise are one step; if the promise cannot be written the reservation is released at once. What is offered is computed from *bag minus own commitments*, so the same stack is never promised twice, and the offer that carries the real number (a partial counteroffer) turns a refusal into a trade.
4. **Reconcile by adopting from the shared record (transferable).** Local state may be lost or stale after a reconnect; the board is the truth. Each tick starts by adopting what the board says is mine, then steps every agreement, then checks stock against promises, in that order. Names derived from what a write is about (the hold id) make retries the same write. A changed inventory is handled by revoking the newest promise as *broken: my stock changed*, not by quietly failing it.
5. **Keep the world act apart from the rules (transferable).** The hand-over (a toss) is the only part that touches the world and the only part not yet run in a world; everything that decides, remembers and verifies is testable without one. The same split lets the director gate it (idle only) without the rules knowing about free time.
6. **A promise ledger keyed on wording has to learn numbers (Minecraft-specific lesson with a general moral).** The ledger identifies a promise by who and the words with the numbers removed, so "give 8 glass" and "give 5 glass" are the same promise; a reopened one now takes the new text, and the engine allows one open agreement per (mate, item, role).

**Proven vs unproven.** Proven (fixtures): partial counteroffer from actual spare quantities, acceptance, refusal, cancellation either way, a fulfilled trade and a disputed one, no second promise of the same stock (three players), reconnect with a changed bag in both directions, lost state files and a kill in the middle of a hand-over, the chat budget and first-person templates, owner-only commands, the director's gate (autopilot busy then idle), the bed's flag and environment. Unproven: any of it on a Minecraft server (the toss, line of sight, name matching), the effect on play (nothing decides to *want* anything yet), multi-party negotiation beyond the double-promise case, long soaks.

## Compare the few allowed plans before starting one (#455)

What held when the bot learned to choose between "dig a new tunnel", "go back to a remembered mine" and "fetch it from my own chest". Minecraft-specific parts are marked; the rest transfers to any agent that picks between ways to reach a goal.

1. **Rules before scores, structurally.** Forbidden, private, unsafe and unfit options are removed first, and a test counts that an eliminated option was never even priced. A score that can outvote a rule eventually will. (Transfers.)
2. **A default that the model must beat, by evidence and by a margin.** The existing behaviour is one of the candidates, priced like the others. The model moves off it only when the winner rests on measured numbers and wins by 1.25x; with sparse evidence the advice is "no preference" and the old picker runs. Cold start therefore equals the baseline exactly (the cold rows of the fixture table are identical to the default). (Transfers.)
3. **Evidence-starved models need a way to start measuring.** Cautious scoring alone never tried an unmeasured option, so nothing could ever be measured. A bounded one-time probe (short trip, well-believed site, once per place) breaks the deadlock. Bound the probe, count it in the ledger. (Transfers.)
4. **Compare forecasts with outcomes in the same record.** Each decision opens a forecast; the outcome closes it with an error. The ledger's bias then corrects the next forecast of that kind, shrunk toward 1 so three samples do not rewrite the model. Error stayed near 0.14 to 0.29 in the fixtures. (Transfers.)
5. **Receding horizon.** Chains of two legs are ranked, only the first leg runs, and the next pick replans from the new facts. A plan made before the world changed is not trusted. (Transfers.)
6. **Shadow first.** In shadow mode the layer decides and records but never acts. The limit: the counterfactual outcome is unknown, so a shadow forecast is checked against what the default produced. Paired on/off trials are still needed. (Transfers.)
7. **Report the world where it loses.** In the fixture with rich tunnels and far mines the forward model is worse (0.56 vs 0.45 minutes per ore) because it spends eight legs learning that. A guide that only shows wins would hide the cost of caution. (Transfers; the numbers are invented.)
8. **Permission is a fact the layer reads, never one it can create.** Retrieval is limited to containers the world memory marks free (the bot's own); a private chest is forbidden and an unknown owner is eliminated. (Minecraft-specific wording, the principle transfers.)

What is not proven: everything above is fixtures with invented worlds. No offline-bed or live run exists, the learner cannot see tunnels (so the branch is priced from a default plus a measured bias), and only ore sources are compared. See `docs/FORWARD-MODEL.md`.

## Give the actor taste, and keep the taste out of the score (#457)

What held when the bot's free time got memories, preferences and optional projects of its own. Minecraft-specific parts are marked; the rest transfers to any actor that has time which is not a task. Code `brain/autopilot/interests.js`, `vista.js`, `whimsy.js`; evidence and limits `docs/WHIMSY-INTERESTS.md`.

1. **Make the protected slot a menu, and put the protections on the menu.** Rest and refusal are options the code adds last and never drops (the cap removes outings first). "May say no" is then a thing the actor does, recorded with a reason, not an absence of action. (Transfers.)
2. **Taste is data only its owner writes, with a floor.** Every write path takes a `source`; anything but the actor's own word is refused and counted. Shifts are clamped around a seed and every leaning has a floor, also on load, so a hand-edited or damaged file cannot zero a preference. Nothing else reads the taste, so there is nothing for a hillclimber to climb. State plainly that this guards data paths, not someone who can edit the code. (Transfers.)
3. **A proposal is not a permission, structurally.** Each idea lists what it needs; the only executable need is "visit"; an idea that needs more is stored as a question and is refused by the same function that accepts choices; the load-time repair puts it back if a file says otherwise. There is no grant in the module to forget to check. Tested by making every building, digging, taking and opening call throw. (Transfers.)
4. **Let a memory ripen before it asks for time.** A viewpoint noticed on a trip becomes an idea only after the player's own patience (days) and only if it matches the taste; at most one new idea a day, three open. A memory recalled the same hour is just the trip. (Transfers; the days are Minecraft-specific.)
5. **Write the decision before the act.** The pick and its reason are saved before the walk; a crash leaves the idea "chosen", and the next day it is still the actor's to finish or drop. Refusal snoozes, a second refusal closes, and a closed idea is never proposed again, so persistence cannot nag. (Transfers.)
6. **Distinct on purpose, from the id.** Two actors given the same memory and the same day choose differently (Ozo goes back to the cliff, Smeo stays home; the shore the other way round), and over 30 days they spend the slot differently while both use it every day. A seed derived from a hash of the id guarantees a third and fourth actor are different people without a table. (Transfers. The Ozo and Smeo seeds are a draft, not Walter's words.)
7. **What was seen, and only that (Minecraft-specific, with a general moral).** The view scan walks a line from the eye to each column and refuses a column behind a block; the fixture walls the ring and the same place scores nothing. Noticing is gated by the same "fair sight" and "nothing near private" rules as the world memory, and notes go through the same scrubber. The moral: make a new source of beliefs pass the old door.
8. **Test fixtures lie in geometry.** The first view-scan thresholds failed on a cliff fixture because the line at the lip passed through the cell the bot stood on, and the first "wall" floated above ground so lines went under it. Both were fixture flaws and both led to a changed threshold or wall; the thresholds are therefore tuned on invented terrain and say nothing about real terrain. Say so in the record. (Transfers.)

**Proven vs unproven.** Proven (fixtures: a block grid, a fake clock and bot, traps on every dangerous call; 17 tests): the full trip, restart, recall-days-later, voluntary revisit, learned preference and second restart; rest, refusal (snooze, close, no re-proposal), abandoning by failure and by the bot's own word, and crash-after-decision; distinct picks for two players over the same memory and over 30 days; proposals needing building never chosen and never able to call a dangerous function, also after file tampering; isolation by world and player including a copied file; privacy; floors, clamp and repair; off by default with the old tests unchanged. Not proven: any real world or offline-bed run; the view thresholds on real terrain; scan cost on a live client; any caller of the choice hook (`G.whimsyChoose`); routing of the questions to Walter; the Ozo and Smeo seeds as the characters Walter intends.

## Turn a long-term ambition into verified dependencies (#456)

A long project (an observatory that needs glass, a mining base that needs storage) is a graph of prerequisites that other projects share, not a list. `brain/autopilot/project.js` and its siblings (long version in `docs/PROJECTS.md`) put one above the roadmap predicates, the goal-pursuing step and the build-outcome checks. Minecraft-specific parts are marked; the rest transfers to any agent with long projects.

1. **Derive what is held, never store it (transfers).** Reservations of material are recomputed from the live projects every time, one hold per shared node, in priority order. Cancelling or finishing a project releases everything by itself, because there is nothing to release. A stored reservation is a leak waiting for a crash.
2. **Shared prerequisites add up (transfers).** A step two projects need has a target equal to the **sum** of what its unfinished dependents still consume, not the larger. A finished dependent, or the half of a build already placed, stops asking.
3. **Plan with the facts the plan rests on; re-plan only what they touch (transfers).** Each node keeps its plan and the facts it read. A changed fact invalidates that node and what depends on it; everything else keeps its plan, and a test counts planner calls. A branch with no known way is blocked alone, and a new fact opens exactly that branch.
4. **A missing measurement is a third state (transfers).** Past its grace, a facility with no output counter, or a check whose fact nobody reports, is `unmeasured`: not working, not broken. The first draft called it broken and would have flagged every facility that nothing yet counts.
5. **Built is not done; judge over eligible time (transfers).** A facility is done only when it **produces** over the hours it could have worked (complete, gates open, the agent watching and in range, steps capped, no credit across a restart). Blocked (a precondition nobody in the code can change, with who can), warming (too early) and broken (cannot do its job, or made nothing) are different answers and ask for different people. A function failure on a finished structure is broken at once, not after a day. (The mob-farm case: it passed its inspection and made nothing on a Peaceful world.)
6. **Delegate to the existing judge instead of copying it (transfers).** For the kinds `brain/outcome` already judges, the graph calls the same function; a test compares the two case by case, so they cannot drift.
7. **Permission is read, scoped and lapses (transfers).** An approval comes from the human's request or a file a human writes; a score, a model or a damaged file never counts. It is for one plan (a hash of node, site and method), so a re-plan that moves the build asks again. A project awaiting approval is paused as a whole from its first leaf: gathering for something nobody agreed to is the same presumption as building it. The first draft paused only at the build.
8. **The agent may decline, with a reason (transfers; the stance is this project's).** `decline` needs a reason and is final for that project. The graph answers only when the real-time controller has already chosen it, so survival, sleep and the agent's own free time are never in its hands.
9. **Hand a second worker a read model that cannot change shape (transfers).** Joint projects (#464) get exclusive claims (no duplicate work), a recovery when a worker leaves, a handoff record, an inspection that only counts when somebody else made it, and a versioned plain-data view. The pure operations do not know who the other worker is.
10. **A zero target is met (found while testing).** A shared stock whose dependents were all finished had a target of 0 and was reported unmet, so a complete facility's prerequisites kept being offered with quantity 0. Test the edge where demand falls to nothing.
11. **Keep permissions independent of scheduling (transfers).** Pause the preferred job after a real partial result. Reload with misleading progress, let competing jobs ask for the same supplies and check what they actually spend. Restore the missing input during a trip and verify that the worker cancels the now unnecessary collection.

**Original graph-only results, before the solo trials.** Proven (41 fixture tests, fake clock, temp folders, no server or model): off by default and nothing written; the two worked examples, shared demand and priority reservations; cycles refused with the graph untouched; only invalidated branches re-planned; approval pauses, lapses with the plan and a denial blocks; blocked / warming / broken / unmeasured / producing; an interrupted build resumed after a restart; a structurally complete farm that made nothing, judged by `brain/outcome`; the joint interface; the real `pursue.js` with the layer off (unchanged) and on. Unproven: any run on an offline bed or a live world; any effect on how well the bot plays; the live feeds for facility output and function checks (none exist, so a live observatory or mining base would read `unmeasured`); anything but pursue acting on a leaf; reservations that other steps respect. For the later solo scheduler simulations and outstanding server validation, see [Projects](../PROJECTS.md).
