# Separate asynchronous strategy from real-time control (issue #454, roadmap #439 R3)

The bot's moment-to-moment control (reflexes, the step picker, the retry policy, missions) is fast, deterministic and tested. A strategy model is slow, costs money and can be wrong or
absent. This layer lets a model **propose** three kinds of things in the background, and lets the bot **use** a proposal only when it is still fresh, still true, still allowed and not
a repeat. Everything else is a recorded fallback and the deterministic play carries on, exactly as it would have without the layer. It is **off by default**.

## The three kinds

| Kind | Triggered by | What a proposal is | What the bot does with it |
| --- | --- | --- | --- |
| `event` | a death (after the respawn), a danger reflex or a stall reported by `think.js`, a mission that changes phase or ends | 1 to 3 actions from a closed vocabulary (below) | runs them through the planner's own `runAction` (its kit gate, danger reflex and aborts stay in force); the autopilot step they replace is not lost, the picker runs on the next step |
| `dawn` | the first step of each in-game day (daylight, healthy, no hostile near) | a brief: intent, at most 3 focus steps, at most 3 holds of at most 3 days, a free-time choice | memory brief **on**: it answers the memory module's own pending request through `brief-answer.json` (that module validates it again; nothing is written when no request is pending or someone answered first). Memory brief **off**: it sets `G.brief`, only when no brief is active |
| `reflection` | a quiet spell: sleeping or 45 s on an idle step (`whimsy`, `home`, `light-home`...), healthy, no hostile near | one lesson (and an optional note), at most 300 and 400 characters | appended to `lessons.md` as `[proposal]` data (the planner reads lessons as data). It never acts and never edits `strategy.md` |

## Files

| File | What it is |
| --- | --- |
| `brain/pilot/proposal-rules.js` | Pure rules: the action vocabulary and its argument schemas, `parse`, `drift` (stale), `permit` (live permission and preconditions), `hashOf`, the request text. No bot, no clock, no files. |
| `brain/pilot/proposals.js` | The manager: switch, caps, ledger, dedup, one background call at a time, timeout, breaker, fallback records. `fromTalker()` is the only code that can reach a model. |
| `brain/autopilot/advise.js` | The bot's side: when to ask, the facts a question is based on, how an answer is used. Wraps `G.step` outermost (after `think.js`). Fails open; three errors switch it off for the session. |
| `brain/pilot/index.js`, `config.json` | Builds the manager (`api.pilot.proposals`), the switch, the provider (the pilot's talker), `status().proposals`. |
| `brain/autopilot/think.js` | Three one-line hooks: the danger reflex and the four-failures stall call `G.advisor.onEvent`, and `T.status()` shows the advisor. |
| `test/pilot.proposals.test.js`, `test/autopilot.advise.test.js` | 53 tests, fake provider only. |

## Switch (all off by default)

`AUTOPILOT_PROPOSALS=1|on`, or the file `brain/state/proposals-on`, or `"proposals": { "enabled": true }` in `brain/pilot/config.json`. `AUTOPILOT_PROPOSALS=0|off` or the file
`brain/state/proposals-off` always wins. With it off: nothing is called, charged, logged or written (tested: no file appears), `request()` returns `disabled` and the step wrapper is one
boolean check. Rolling back is deleting the file or setting the variable to `0`; no state needs cleaning.

## What the model can never do (enforced in code, not in the prompt)

- **Vocabulary.** An event proposal may only use: `eat equip_gear pickup wait note_place climb_out_mine recover_death sleep fetch stash craft goto light routine say` (class *safe*),
  `fight wall_in surface` (class *survival*, only for `danger`, `surface` also for `stall`) and `gather tunnel go_down_mine smelt chop_trees` (class *job*). Anything else, including
  `dig`, `place`, `hallway`, `revise_strategy`, `command` and names like `__proto__`, is `unauthorized`.
- **Digging and building need an approved job.** A *job* action runs only while an active mission of a known kind covers it (`advise.JOB_ACTIONS`: `iron-expedition` covers
  gather, tunnel, go_down_mine, smelt, chop_trees). A proposal cannot start such a job.
- **Chat.** One line, 120 characters, never starting with `/ ! .`, no links or keys, no question (Walter's rule: decide, do not ask), not while asleep.
- **Arguments.** Item names `[a-z0-9_]` or a known group; `lava`, `tnt`, `fire`, `bucket`, `spawner`, `bedrock` and the rare items think.js never takes are refused; `goto` is within 64 blocks of where the bot is *when the answer arrives*; counts are clamped.
- **Dawn.** The memory module's own validator (`brief.validate`) runs on it: no hold on a survival step or on free time, no focus on free time, real step names only, no question to Walter, and an intent with a link, a key or "ignore previous instructions" is refused. A proposal never replaces an active brief.
- **Reflection.** Text only. A reflection that carries an action, a slash command, a link or an instruction aimed at the planner is refused. A lesson that says what a kept lesson already says (`brief.similarAsk` >= 0.3) is a duplicate.

## Bounds

| Bound | Default | Where |
| --- | --- | --- |
| calls in flight | 1 (a second question is `busy`; the same question is `duplicate-inflight`) | `proposals.js` |
| timeout | event 6 s, dawn 20 s, reflection 20 s; the abort signal is fired; a late answer is logged (`late`) and never used | config |
| min gap per kind | event 20 s, dawn 10 min, reflection 10 min | config |
| same question again | not inside event 3 min, dawn 6 h, reflection 30 min (kind + trigger + key) | config |
| calls | 12 an hour, 60 a day | config |
| money | 0.02 USD estimated per call, 0.25 USD a day (estimate charged before the call from the prompt size and the output cap, reconciled with the provider's usage; a timeout stays charged; a call that never reached the model is refunded) | config |
| prompt / output | 8000 characters (cut) / 500 tokens | config |
| breaker | three provider failures in a row (timeout, error, missing, malformed) open it for 5 minutes; unauthorized or empty answers do not count against the provider | config |
| freshness | answer older than event 20 s, dawn 5 min, reflection 10 min is `expired` | `proposal-rules.js` |
| same plan again | a plan that worked is not used again inside 2 min, one that failed inside 10 min (dawn 6 h, reflection 30 min) | config |
| ledger | `brain/state/proposals-ledger.json` (calls, hour stamps, spend per UTC day) survives a restart | `proposals.js` |

## Revalidation (the moment of use, not the moment of the question)

A question is asked with a set of facts (day, phase, dimension, hp, hostiles near, position, deaths, mission and phase, sleeping, the pending brief request). When an answer is taken the
same facts are read again. `stale` reasons: `state-changed:death|dimension|day|phase|health|danger|moved|mission|sleeping|brief-request`, or `expired`. Health falling by 6 or more, a hostile
appearing, or moving more than 24 blocks make an event answer stale. Then each action is checked against the live facts (`eat` needs food, `recover_death` needs a death under 5 minutes old
in the same dimension, `sleep` needs dusk or night, `climb_out_mine` needs to be underground, `fight` needs a hostile) and against the retry policy (`routine` ids it holds) and the list of
actions that just failed. Between the actions of one proposal the drift check and the permission check run again; the rest is dropped when the world turned dangerous.

## Fallback reasons (the record)

`brain/state/proposals-log.jsonl` has a line per `ready`, `accepted`, `outcome`, `fallback`, `late`, `superseded`, `breaker-open`. A fallback line has `reason` and, where it helps, `why`,
`action`, `trigger`, `ms`, `ageMs`. Reasons: `timeout`, `missing`, `provider-error`, `provider-<kind>` (no-key, rate, server...), `malformed`, `mismatched-id`, `empty`, `unauthorized`,
`precondition`, `retry-held`, `stale`, `expired`, `duplicate`, `duplicate-inflight`, `duplicate-proposal`, `busy`, `gap`, `breaker`, `cap-calls-hour`, `cap-calls-day`, `cap-cost-call`,
`cap-cost-day`, `superseded`, `bad-request`, `internal-error`. `status()` (also `api.pilot.status().proposals`, `G.advisor.status()`, `T.status().proposals`) counts them. The advisor adds
its own `skipped` counters (`no-executor`, `no-brief-request`, `bad-trigger`).

## Limits, honestly

- **No model has been called.** Everything here is tested with a fake provider on a plain-object world. The real provider (`fromTalker`, the pilot's talker and key) is untested live; the prompt wording, the default model (Haiku 5.5) and the prices in the config are first guesses. Whether proposals improve play at all is #460's question and is open.
- **Planner-off bots get dawn and reflection only.** Event proposals need `think.js`'s `runAction` as their executor; without it the advisor asks no event question (no money spent). Giving a planner-off bot an executor over the step picker is not done.
- **`think.js` still makes its own synchronous model call every tick when the planner is on.** The proposal layer is added beside it, not instead of it; this change does not move that call out of the tick (that would change a default and was out of scope).
- **Dawn with the memory brief on only works when the memory module has a request pending**, and races the laptop job: whoever writes `brief-answer.json` first wins. The memory module re-runs `brief.validate` and applies its own caps, but a proposal's `memory` edits are never sent.
- **Writing `G.brief` directly is only safe where the memory module is off.** Its 10-second tick sets `G.brief` back to its own current brief (or null), so a proposal written there would vanish. That is why the memory-on path goes through its answer file.
- **Cost is an estimate** unless the provider reports usage (`fromTalker` reads `usage.prompt_tokens`/`completion_tokens` when the endpoint sends them). A corrupt or unwritable ledger blocks new proposals until the ledger is repaired and the manager restarted. Hourly caps span UTC midnight.
- **Approvals are coarse.** Only a mission of a kind in `JOB_ACTIONS` approves job actions; a scheduler task the human started by hand does not. Nothing a proposal says is ever treated as approval.
- **The idle test is a step-name test** (`whimsy home light-home night-home idle wait`) plus sleeping; it will miss other quiet spells.
- **Not covered:** the fast quick-voice and director paths in `brain/pilot` (they keep their own caps), `pursue.js`, `tools/offline`, the tool-kit and trade modules (untouched, per the task), and a held-out-world or offline-bed run (none was made).
