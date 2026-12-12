// brain/contracts/schema: the typed records that travel from what the bot sees to what it decided to what actually happened (issue #441, roadmap #439).
// Pure data and JSDoc: no bot, no clock, no files. brain/INTERFACE.md section 15 says who produces and who reads each record.
//
// One record = one JSON line.  { v, ev, cid, at, ... }      v: contract version (this file's VERSION), ev: the kind, cid: the correlation id,
// at: ISO UTC time. The kind's own fields are in KINDS below. A chain is every record that shares a cid:
//
//     observation  ->  decision  ->  (skill)  ->  outcome          one cid, e.g. "c-lq3f9a-1"
//
// Rules of the format (the reason for each is in INTERFACE.md section 15):
//   * additive changes keep VERSION; anything that renames, removes or changes the meaning of a field bumps it and adds a MIGRATIONS entry
//   * writers are strict (unknown fields are dropped, strings are cut, secrets are removed: sanitize.js); readers are tolerant (validate.js)
//   * the record says what was seen, chosen and checked. It never carries chat text, credentials or a model's own reasoning.
'use strict'

const VERSION = 1

/** @typedef {{ v: number, ev: string, cid: string, at: string, n?: number, ep?: string, bot?: string, trunc?: 1 }} Envelope
 *  every record: contract version, kind, correlation id, ISO time, then (set by the recorder) a per-process sequence number, the episode id, the bot name */

/** @typedef {Envelope & { ev: 'observation', source: string, facts?: Object }} Observation
 *  what a perception module saw. source = the module (`runlog`, `senses`, ...); facts = a small flat object: pos [x,y,z], hp, food, held, light, threats ... */

/** @typedef {Envelope & { ev: 'decision', by: string, action: string, goal?: string, args?: Object, why?: string, planner?: 'deterministic'|'model'|'manual'|'unknown', resumes?: string }} Decision
 *  the action that was selected. by = the deciding module; action = a skill or step id; why = one short sentence from code or a model's ANSWER (never its reasoning);
 *  resumes = the cid of an interrupted chain this one picks up (#458) */

/** @typedef {Envelope & { ev: 'skill', skill: string, skillV?: number, args?: Object, expect?: Object }} SkillRun
 *  a skill started. expect = the prediction it made (what it should change), for the outcome to be checked against (#443) */

/** @typedef {Envelope & { ev: 'outcome', status: 'success'|'failure'|'partial'|'aborted'|'unknown', verified?: 'none'|'self'|'checked', ms?: number, evidence?: Object, why?: string, action?: string }} Outcome
 *  how it ended. verified: `none` (nobody looked), `self` (the code that acted said it worked), `checked` (an independent post-condition was read from the world) */

/**
 * @typedef {Object} SkillSpec  a skill's static description (the planner's menu entry, #443 fills it in)
 * @property {number} v         contract version
 * @property {string} id        skill id (the step/skill name the planner uses)
 * @property {number} version   the skill's own version; bump when its behaviour changes so outcomes are comparable
 * @property {string[]} [requires]   prerequisites as short condition names (`has:pickaxe`, `light>=8`, `dim:overworld`)
 * @property {Object} [predicts]     what it should change if it works (`{ gain: { raw_iron: 3 }, ms: 90000 }`)
 * @property {string[]} [verifies]   the post-conditions that make an outcome `checked`
 * @property {string} [owner]        module that implements it
 */

/** @typedef {Envelope & { ev: 'goal', goal: string, kind?: string, priority?: number, budget?: Object, by?: string }} GoalRec  the aim a chain served (#458) */
/** @typedef {Envelope & { ev: 'candidate', cand: string, action: string, args?: Object, src?: string }} Candidate  one option that was on the table; cand is its id within the chain */
/** @typedef {Envelope & { ev: 'exclusion', cand: string, rule: string, why?: string }} Exclusion  why an option was removed (rule = a short code) */
/** @typedef {Envelope & { ev: 'forecast', cand: string, p?: number, cost?: Object, gain?: Object, basis?: 'static'|'learned'|'model'|'unknown' }} Forecast  what was expected of an option before choosing */
/** @typedef {Envelope & { ev: 'selection', chosen: string, of?: number, basis?: string, margin?: number }} Selection  which candidate won and by what rule */
/** @typedef {Envelope & { ev: 'interruption', reason: string, by?: string, action?: string, resumable?: boolean, why?: string }} Interruption  a chain stopped before its outcome */
/** @typedef {Envelope & { ev: 'episode', phase: 'start'|'end', name?: string, goal?: string, status?: string, why?: string }} Episode  an expedition: records carry its id as ep; cid of these records is the ep id */

// field types: str[:max] int num prob (0..1) bool obj cid enum:<name>
const ENUMS = {
  status: ['success', 'failure', 'partial', 'aborted', 'unknown'],
  verified: ['none', 'self', 'checked'],
  planner: ['deterministic', 'model', 'manual', 'unknown'],
  interrupt: ['preempt', 'restart', 'abort', 'death', 'timeout', 'user', 'error', 'unknown'],
  basis: ['static', 'learned', 'model', 'unknown'],
  phase: ['start', 'end']
}

const KINDS = {
  observation: { req: { source: 'str:40' }, opt: { facts: 'obj' } },
  decision: { req: { by: 'str:40', action: 'str:60' }, opt: { goal: 'str:80', args: 'obj', why: 'str:160', planner: 'enum:planner', resumes: 'cid' } },
  skill: { req: { skill: 'str:60' }, opt: { skillV: 'int', args: 'obj', expect: 'obj' } },
  outcome: { req: { status: 'enum:status' }, opt: { verified: 'enum:verified', ms: 'num', evidence: 'obj', why: 'str:160', action: 'str:60' } },
  // issue #458: what was weighed before the choice, and what stopped a chain
  goal: { req: { goal: 'str:80' }, opt: { kind: 'str:24', priority: 'num', budget: 'obj', by: 'str:40' } },
  candidate: { req: { cand: 'str:24', action: 'str:60' }, opt: { args: 'obj', src: 'str:24' } },
  exclusion: { req: { cand: 'str:24', rule: 'str:40' }, opt: { why: 'str:160' } },
  forecast: { req: { cand: 'str:24' }, opt: { p: 'prob', cost: 'obj', gain: 'obj', basis: 'enum:basis' } },
  selection: { req: { chosen: 'str:24' }, opt: { of: 'int', basis: 'str:40', margin: 'num' } },
  interruption: { req: { reason: 'enum:interrupt' }, opt: { by: 'str:40', action: 'str:60', resumable: 'bool', why: 'str:160' } },
  episode: { req: { phase: 'enum:phase' }, opt: { name: 'str:60', goal: 'str:80', status: 'enum:status', why: 'str:160' } }
}

// the fields every record may carry besides its kind's own (the recorder sets n, ep, bot)
const ENVELOPE = { v: 'int', ev: 'str:24', cid: 'cid', at: 'str:32', n: 'int', ep: 'cid', bot: 'str:40', trunc: 'int' }

// version -> (record) => record of version+1. Empty while only v1 exists; a bump to v2 adds MIGRATIONS[1] and readers upgrade on read (validate.upgrade).
const MIGRATIONS = {}

module.exports = { VERSION, ENUMS, KINDS, ENVELOPE, MIGRATIONS }
