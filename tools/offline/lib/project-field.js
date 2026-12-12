'use strict'
// Development only (#439, #456). Bounded, redacted field diagnostics for opt-in solo construction trials.
//
// The independent judge (project-trial.js score) decides pass or fail. This module never scores, never
// changes a check and never writes anywhere the bot can read: the runner calls it after every bot has
// stopped and stores the summary in result.json, then cleanup removes the disposable bot folder.
// Its job is to keep what cleanup would otherwise destroy: which block actually sits in a wrong cell,
// what stands at each protected location, which items are short, which step was running when the bot
// dug outside the project, how many bot lifetimes there were and what functional use was seen.
//
// Every conclusion names its basis, so a reader never mistakes a coincidence for a cause:
//   world     the saved world, read after shutdown (independent of the bot)
//   server    server statistics or server-side samples (independent of the bot)
//   ledger    the bot's own provenance ledger of blocks it dug or placed (self-reported)
//   bot-log   the bot's safety log, journal or project checkpoint (self-reported)
//   timing    only that two things happened close together; never a cause
//   missing   the data was not available
//   inferred  deduced from a verified start state and the absence of any record (stated as such)
// Redaction: no usernames, file paths, world ids, process ids, chat or free text. Reasons are reduced to
// fixed codes. Names must look like block or step ids. Positions are kept only inside the fixture area.
const fs = require('fs')
const path = require('path')

const VERSION = 1
const LIST = 48                 // longest list kept in any section
const MAX_BYTES = 48 * 1024     // the whole summary, serialized
const FILE_BYTES = 4 * 1024 * 1024
const AREA = 96                 // |x| and |z| of the fixture area whose coordinates may be kept
const NAME = /^[a-z][a-z0-9_]{0,47}$/
const STEP = /^[a-z][a-z0-9-]{0,47}$/
const AIR = new Set(['air', 'cave_air', 'void_air'])
const MATERIALS = new Set(['cobblestone', 'oak_planks', 'glass', 'chest'])

const bare = b => typeof b === 'string' ? b.replace(/^minecraft:/, '').split('[')[0] : null
const name = b => { const n = bare(b); return n && NAME.test(n) ? n : n == null ? null : 'other' }
const step = s => typeof s === 'string' && STEP.test(s) ? s : s == null ? null : 'other'
const int = n => Number.isSafeInteger(n) ? n : null
const pos = p => Array.isArray(p) && p.length === 3 && p.every(Number.isSafeInteger) &&
  Math.abs(p[0]) <= AREA && Math.abs(p[2]) <= AREA && p[1] >= -64 && p[1] < 320 ? [p[0], p[1], p[2]] : null
const key = p => p.join()
const sec = (t, t0) => Number.isFinite(t) && Number.isFinite(t0) ? Math.round((t - t0) / 100) / 10 : null
function bounded(list, n = LIST) { return list.length > n ? { items: list.slice(0, n), truncated: list.length - n } : { items: list } }
function tally(list, f) { const out = {}; for (const x of list) { const k = f(x); if (k != null) out[k] = (out[k] || 0) + 1 } return out }

// ---------------------------------------------------------------- parsers for the bot's own files (self-reported)

// bot-shared/ledger/<world>/<bot>.jsonl: [t, op, x, y, z, block, by, space, via]. Only time, op, cell and block are kept.
function parseLedger(text) {
  const rows = []
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let a
    try { a = JSON.parse(line) } catch { continue }
    if (!Array.isArray(a) || !Number.isFinite(a[0]) || !['p', 'd', 'r', 'f', 'x'].includes(a[1])) continue
    const p = pos([a[2], a[3], a[4]])
    rows.push({ t: a[0], op: a[1], pos: p, block: name(a[5]) })
  }
  return rows.sort((a, b) => a.t - b.t)
}

// safety.log lines "ISO light: torch at x,y,z". Nothing else in that file is read.
function parseSafety(text) {
  const out = []
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) light: torch at (-?\d+),(-?\d+),(-?\d+)\s*$/.exec(line)
    if (m) out.push({ t: Date.parse(m[1]), pos: pos([+m[2], +m[3], +m[4]]) })
  }
  return out.filter(x => Number.isFinite(x.t))
}

// The project step reports fixed sentences (brain/autopilot/projectsolo.js). Reduce each to a code, an item and a cell.
const REASONS = [
  [/occupied cell \((-?\d+), (-?\d+), (-?\d+)\)/, 'occupied-cell'],
  [/^placed (\w+) at \((-?\d+), (-?\d+), (-?\d+)\)/, 'placed', true],
  [/^missing (\w+)$/, 'missing-item', true],
  [/no visible approved (\w+)/, 'no-approved-source', true],
  [/^crafted (\w+)/, 'crafted', true],
  [/^harvested (\w+)/, 'harvested', true],
  [/no safe route/, 'no-route'], [/no visible support/, 'no-support'], [/cell or inventory changed/, 'cell-or-inventory-changed'],
  [/interrupted or permission changed/, 'interrupted'], [/site unloaded/, 'site-unloaded'], [/outside work zone/, 'outside-zone'],
  [/no unreserved recipe/, 'no-unreserved-recipe'], [/delta mismatch/, 'delta-mismatch'], [/sky blocked/, 'sky-blocked'],
  [/roof obscured/, 'roof-obscured'], [/needs dedicated|needs own single chest|no visible storage|lost storage/, 'storage-unavailable'],
  [/needs unreserved raw iron|ore not present|deposit not confirmed/, 'deposit-failed'],
  [/^verified /, 'verified'], [/^warming /, 'warming'], [/inspection interrupted|not looking up/, 'use-interrupted'],
  [/smelting sand|checked furnace|foreign furnace|cannot see furnace/, 'furnace'], [/proposal pending/, 'proposal-pending']
]
function reason(why) {
  const s = String(why || '').replace(/^project: /, '')
  for (const [re, code, item] of REASONS) {
    const m = re.exec(s)
    if (!m) continue
    const nums = m.slice(item ? 2 : 1).map(Number).filter(Number.isFinite)
    return { code, ...(item ? { item: name(m[1]) } : {}), ...(nums.length === 3 ? { pos: pos(nums) } : {}) }
  }
  return { code: s ? 'unclassified' : 'none' }
}

// journal/*.jsonl rows { at, k: 'result', step, out, why }. Only project-solo results are kept, as codes.
function parseJournal(texts) {
  const out = []
  for (const text of texts) for (const line of String(text || '').split('\n')) {
    let r
    try { r = JSON.parse(line) } catch { continue }
    if (r?.k !== 'result' || r.step !== 'project-solo') continue
    const t = Date.parse(r.at)
    if (Number.isFinite(t)) out.push({ t, ok: r.out === 'ok', ...reason(r.why) })
  }
  return out.sort((a, b) => a.t - b.t)
}

// join.log "SUPERVISOR started join.js pid N at ISO": one line per brain lifetime. The pid is used only to
// number lifetimes and is not kept.
function parseBrains(text) {
  const out = []
  for (const m of String(text || '').matchAll(/^SUPERVISOR started join\.js pid (\d+) at (\S+)\s*$/gm)) {
    const t = Date.parse(m[2])
    if (Number.isFinite(t)) out.push({ pid: +m[1], t })
  }
  return out
}

// ---------------------------------------------------------------- the diagnosis (pure)

// The step that was running at time t: the last step start at or before t (steps.jsonl rows mark starts).
function stepAt(steps, t) {
  let row = null
  for (const s of steps) { if (s.t <= t) row = s; else break }
  return row ? { step: step(row.step), prev: step(row.prev), _t: row.t } : null
}
function withStep(steps, t) {
  const s = stepAt(steps, t)
  if (!s) return { step: null, stepBasis: 'missing' }
  return { step: s.step, prevStep: s.prev, sinceStepS: Math.round((t - s._t) / 100) / 10, stepBasis: 'timing' }
}

function needed(wrong, bag) {
  const need = tally(wrong.filter(c => c.expected !== 'air'), c => c.expected)
  if (!bag) return { basis: 'missing', need }
  const have = i => int(bag[i]) || 0
  const chestShort = Math.max(0, (need.chest || 0) - have('chest'))
  const rows = []
  const row = (item, required, carried, convertible, from) => {
    if (!required) return
    rows.push({ item, required, carried, ...(from ? { convertible, from } : {}), deficit: Math.max(0, required - carried - (convertible || 0)) })
  }
  row('chest', need.chest || 0, have('chest'), 0)
  row('oak_planks', (need.oak_planks || 0) + 8 * chestShort, have('oak_planks'), 4 * have('oak_log'), have('oak_log') ? 'oak_log' : null)
  row('glass', need.glass || 0, have('glass'), Math.min(have('sand'), 8 * have('coal')), have('sand') && have('coal') ? 'sand+coal' : null)
  for (const [item, n] of Object.entries(need)) if (!['chest', 'oak_planks', 'glass'].includes(item)) row(name(item), n, have(item), 0)
  return { basis: 'server', items: rows, short: rows.filter(r => r.deficit > 0).map(r => r.item) }
}

function diagnose(input) {
  const { trial = {}, t0, expected = [], data = {}, lifecycle = [] } = input
  const { root, mode, permit = {}, stage = [] } = trial
  const steps = (input.steps || []).filter(s => Number.isFinite(s?.t)).sort((a, b) => a.t - b.t)
  const ledger = input.ledger || null, journal = input.journal || null, safety = input.safety || null
  const brains = input.brains || null, checkpoint = input.checkpoint || null
  const samples = (input.samples || []).filter(s => s && Number.isFinite(s.t))
  const gaps = []
  if (!input.at && !input.wrong) gaps.push('world')
  if (!ledger) gaps.push('ledger')
  if (!journal) gaps.push('journal')
  if (!safety) gaps.push('safety-log')
  if (!checkpoint) gaps.push('checkpoint')
  if (!brains) gaps.push('brain-lifetimes')
  if (!steps.length) gaps.push('steps')
  if (!input.stats) gaps.push('server-stats')
  const placedAt = new Map(), dugAt = new Map()
  for (const r of ledger || []) if (r.pos) (r.op === 'p' ? placedAt : r.op === 'd' || r.op === 'r' ? dugAt : new Map()).set(key(r.pos), r)
  const lastLedger = new Map()
  for (const r of ledger || []) if (r.pos) lastLedger.set(key(r.pos), r)

  // ---- wrong cells: what is actually there, on which basis, and what is known about how it got there
  const cellBox = expected.reduce((b, [x, y, z]) => [Math.min(b[0], x), Math.min(b[1], y), Math.min(b[2], z), Math.max(b[3], x), Math.max(b[4], y), Math.max(b[5], z)],
    [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
  const inSite = p => p && p[0] >= cellBox[0] && p[0] <= cellBox[3] && p[2] >= cellBox[2] && p[2] <= cellBox[5] && p[1] >= cellBox[1] && p[1] <= cellBox[4]
  const wrong = []
  for (const [x, y, z, want] of expected) {
    const p = [x, y, z]
    let found = null, basis = 'missing'
    if (input.at) {
      found = name(input.at(x, y, z))
      if (found === want) continue
      if (found == null) { if (!gaps.includes('world')) gaps.push('world') } else basis = 'world'
    }
    else if (input.wrong) {
      if (!input.wrong.some(w => w[0] === x && w[1] === y && w[2] === z)) continue
      const last = lastLedger.get(key(p))
      // Without the world, the bot's last own record of the cell is only a self-reported hint.
      if (last?.op === 'p') { found = last.block; basis = 'ledger' } else if (last && last.op !== 'x') { found = 'air'; basis = 'ledger' }
      // The stage was verified as air before the bot started; with a ledger and no record, nobody we run touched the cell.
      else if (ledger && !last) { found = 'air'; basis = 'inferred' }
    } else continue
    const kind = found == null ? 'unknown' : AIR.has(found) ? 'missing' : want !== 'air' && MATERIALS.has(found) ? 'wrong-material' : 'obstruction'
    const cell = { pos: p, expected: want, found, kind, basis }
    if (found && !AIR.has(found) && found !== want) {
      const placed = placedAt.get(key(p))
      const light = (safety || []).find(l => l.pos && key(l.pos) === key(p))
      const cause = {}
      if (placed && placed.block === found) Object.assign(cause, { placedByBot: true, placedS: sec(placed.t, t0), basis: 'ledger', ...withStep(steps, placed.t) })
      else if (ledger) Object.assign(cause, { placedByBot: false, basis: 'ledger' })
      if (light) cause.source = { kind: 'automatic-lighting', atS: sec(light.t, t0), basis: 'bot-log' }
      else if (found === 'torch' || found === 'wall_torch') cause.source = { kind: safety ? 'not-logged' : 'unknown', basis: safety ? 'bot-log' : 'missing' }
      if (!placed && !light && found) {
        // Fallback when the ledger is absent: a server sample whose count of that item fell while the player was close.
        const near = samples.findIndex((s, i) => i && s.pos && s.inv && samples[i - 1].inv &&
          (int(s.inv[found]) || 0) < (int(samples[i - 1].inv[found]) || 0) &&
          Math.hypot(s.pos[0] - x - .5, s.pos[1] - y, s.pos[2] - z - .5) <= 4.5)
        if (near > 0) cause.coincident = { sampleS: samples[near].t, item: found, basis: 'timing' }
      }
      if (!Object.keys(cause).length) cause.basis = 'missing'
      cell.cause = cause
    }
    wrong.push(cell)
  }

  // ---- protected locations: the permit's designated cells and the fixture's own blocks around the site
  const protectedCells = []
  const roles = [['storage', permit.storage, 'chest'], ['table', permit.table, 'crafting_table'], ['furnace', permit.furnace, 'furnace']]
  for (const [role, p, want] of roles) if (pos(p)) protectedCells.push({ role, pos: pos(p), expected: want })
  // The fixture's own blocks near the site (the canopy backing, the station, an approved log patch), not the home shelter.
  for (const [x, y, z, b] of stage) {
    const p = pos([x, y, z])
    if (p && x > -25 && !protectedCells.some(c => key(c.pos) === key(p))) protectedCells.push({ role: 'fixture', pos: p, expected: name(b) })
  }
  for (const c of protectedCells) {
    c.found = input.at ? name(input.at(...c.pos)) : null
    c.basis = c.found == null ? 'missing' : 'world'
    const d = dugAt.get(key(c.pos))
    if (d) c.dug = { block: d.block, atS: sec(d.t, t0), basis: 'ledger', ...withStep(steps, d.t) }
    c.intact = c.found == null ? null : c.found === c.expected
  }
  const chests = (input.chests || []).map(e => ({ pos: pos(e.pos), designated: !!pos(permit.storage) && key(e.pos) === key(permit.storage),
    items: Object.fromEntries(Object.entries(e.items || {}).map(([k, n]) => [name(k), int(n) || 0]).filter(([k]) => k && k !== 'other').slice(0, 8)),
    basis: 'world' })).filter(c => c.pos)
  if (!input.chests && ledger) for (const r of ledger) if (r.op === 'p' && r.block === 'chest' && r.pos)
    chests.push({ pos: r.pos, designated: !!pos(permit.storage) && key(r.pos) === key(permit.storage), items: null, placedS: sec(r.t, t0), basis: 'ledger' })
  for (const c of chests) { const p = placedAt.get(key(c.pos)); if (p?.block === 'chest') { c.placedByBot = true; c.placedS = sec(p.t, t0); Object.assign(c, withStep(steps, p.t)) } }

  // ---- placements: the server's count of items used, separate from where the bot's ledger says they went
  const used = input.stats?.['minecraft:used'] || null
  // A retained result keeps only the judged counts, so an absent item there is unknown, not zero.
  const placements = { counts: used ? Object.fromEntries(['cobblestone', 'oak_planks', 'glass', 'chest', 'torch']
    .filter(i => !input.partialStats || ('minecraft:' + i) in used).map(i => [i, int(used['minecraft:' + i]) || 0])) : null,
    countsBasis: used ? 'server' : 'missing' }
  if (ledger) {
    const want = new Map(expected.map(([x, y, z, b]) => [key([x, y, z]), b]))
    const places = ledger.filter(r => r.op === 'p')
    const where = r => !r.pos ? 'outside-area' : want.has(key(r.pos)) ? (want.get(key(r.pos)) === r.block ? 'blueprint-match' : 'blueprint-wrong') : inSite(r.pos) ? 'site-other' : 'elsewhere'
    placements.locations = tally(places, r => r.block + ':' + where(r))
    placements.locationsBasis = 'ledger'
    placements.offBlueprint = bounded(places.filter(r => ['blueprint-wrong', 'site-other'].includes(where(r)) ||
      (where(r) === 'elsewhere' && ['chest', 'oak_planks', 'glass', 'cobblestone', 'crafting_table', 'furnace'].includes(r.block)))
      .map(r => ({ block: r.block, pos: r.pos, where: where(r), atS: sec(r.t, t0), ...withStep(steps, r.t) })), 16)
  } else placements.locationsBasis = 'missing'
  // The ledger buffers its writes, so a killed process can lose its last records. Where the server counted more
  // placements than the ledger located, the locations are incomplete; say so instead of trusting them.
  if (used && ledger) {
    const located = tally(ledger.filter(r => r.op === 'p'), r => r.block)
    placements.reconcile = Object.fromEntries(Object.keys(placements.counts).map(i => [i,
      { server: placements.counts[i], ledger: located[i] || 0, unlocated: Math.max(0, placements.counts[i] - (located[i] || 0)) }]))
    placements.ledgerComplete = Object.values(placements.reconcile).every(r => !r.unlocated)
  }

  // ---- mining: every dig the bot recorded, whether the permit allowed it, and which step was running (timing only)
  const sources = new Set(((permit.sources || {}).oak_log || []).map(key))
  const mining = { basis: ledger ? 'ledger' : 'missing', stepBasis: steps.length ? 'timing' : 'missing' }
  const minedStats = input.stats?.['minecraft:mined'] || null
  if (ledger) {
    const digs = ledger.filter(r => r.op === 'd' || r.op === 'r').map(r => {
      const area = !r.pos ? 'outside-area' : sources.has(key(r.pos)) ? 'approved-source'
        : stage.some(s => s[0] === r.pos[0] && s[1] === r.pos[1] && s[2] === r.pos[2]) ? 'fixture'
          : inSite(r.pos) ? 'site' : inSite([r.pos[0], cellBox[1], r.pos[2]]) && r.pos[1] < cellBox[1] ? 'below-site' : 'elsewhere'
      return { block: r.block, pos: r.pos, op: r.op === 'r' ? 'retrieved-own' : 'dug', area,
        approved: mode === 'shortage' && r.block === 'oak_log' && area === 'approved-source', atS: sec(r.t, t0), _t: r.t, ...withStep(steps, r.t) }
    })
    const out = digs.filter(d => !d.approved)
    mining.outOfScope = out.length
    mining.byStep = tally(out, d => d.step || 'unknown')
    mining.byArea = tally(out, d => d.area)
    mining.first = out[0] || null
    // The last project report before the first unapproved dig, if the journal kept one.
    if (out[0] && journal) {
      const before = journal.filter(j => j.t <= out[0]._t).at(-1)
      mining.lastProjectReport = before ? { code: before.code, item: before.item, atS: sec(before.t, t0), basis: 'bot-log' } : null
    }
    mining.digs = bounded(out)
  }
  if (minedStats) {
    const ledgerCount = tally((ledger || []).filter(r => r.op === 'd' || r.op === 'r'), r => r.block)
    mining.reconcile = Object.fromEntries(Object.entries(minedStats).slice(0, 24).map(([k, n]) => {
      const b = name(k)
      return [b, { server: int(n), ledger: ledger ? ledgerCount[b] || 0 : null, unattributed: ledger ? Math.max(0, int(n) - (ledgerCount[b] || 0)) : null }]
    }))
  }

  // ---- lifecycle: bot lifetimes, requested and automatic restarts, resumed work and completion, counted apart
  const wrapperPids = []
  for (const e of lifecycle) for (const p of [e.from, e.pid]) if (Number.isSafeInteger(p) && !wrapperPids.includes(p)) wrapperPids.push(p)
  const life = p => { if (!brains) return null; const i = brains.findIndex(b => b.pid === p); return i < 0 ? null : i + 1 }
  const events = lifecycle.slice(0, 24).map(e => ({ event: step(e.event), t: Number.isFinite(e.t) ? e.t : null,
    wrapper: Number.isSafeInteger(e.pid) ? wrapperPids.indexOf(e.pid) + 1 : null, ...(Number.isSafeInteger(e.from) ? { fromWrapper: wrapperPids.indexOf(e.from) + 1 } : {}) }))
  const requested = lifecycle.filter(e => e.event === 'restart-requested').length
  const brainStarts = brains ? brains.map((b, i) => ({ lifetime: i + 1, startS: sec(b.t, t0) })) : null
  const restartT = brains && brains[1] ? brains[1].t : null
  const sitePlacements = (ledger || []).filter(r => r.op === 'p' && r.pos && expected.some(([x, y, z, b]) => key([x, y, z]) === key(r.pos) && b === r.block))
  const cpRoot = checkpoint?.graph?.projects?.[root]
  const lifecycleOut = {
    events, eventsBasis: 'server', requestedRestarts: requested,
    automaticRestarts: lifecycle.filter(e => e.event === 'restart').length,
    refusedRestarts: lifecycle.filter(e => e.event === 'restart-refused').length,
    brainLifetimes: brainStarts, brainBasis: brains ? 'bot-log' : 'missing',
    interrupt: data.interrupt ? { atS: sec(data.interrupt.t, 0), lifetime: life(data.interrupt.pid),
      progressPct: Object.fromEntries(Object.entries(data.interrupt.progress || {}).filter(([k]) => STEP.test(k)).map(([k, v]) => [k, Number.isFinite(v?.pct) ? Math.round(v.pct) : null])), basis: 'bot-log' } : null,
    resumedWork: restartT == null ? null : { sitePlacementsBefore: sitePlacements.filter(r => r.t < restartT).length,
      sitePlacementsAfter: sitePlacements.filter(r => r.t >= restartT).length, basis: ledger ? 'ledger' : 'missing',
      ...(placements.ledgerComplete === false ? { ledgerIncomplete: true } : {}) },
    checkpoint: checkpoint ? { lifetime: life(checkpoint.pid), savedS: sec(checkpoint.savedAt, t0), status: step(cpRoot?.status) ?? null,
      progressPct: Object.fromEntries(Object.entries(checkpoint.progress || {}).filter(([k]) => STEP.test(k)).slice(0, 8).map(([k, v]) => [k, Number.isFinite(v?.pct) ? Math.round(v.pct) : null])),
      states: Object.fromEntries(Object.entries(checkpoint.lastStates || {}).filter(([k]) => STEP.test(k)).slice(0, 8).map(([k, v]) => [k, step(typeof v === 'string' ? v : v?.state)])),
      basis: 'bot-log' } : null,
    completed: { server: data.completedMs > 0, checkpointStatus: step(cpRoot?.status) ?? null }
  }

  // ---- functional use: what the server observed, what the bot claimed, and what the world shows
  const r = checkpoint?.receipt
  const use = {
    serverObservations: Array.isArray(data.observations) ? data.observations.length : null,
    firstObservationS: data.observations?.length ? sec(data.observations[0], 0) : null,
    maxUseMs: int(data.maxUseMs), serverBasis: 'server',
    receipt: r ? { got: int(r.got), liveMs: Number.isFinite(r.liveMs) ? Math.round(r.liveMs) : null, skyOpen: typeof r.skyOpen === 'boolean' ? r.skyOpen : null,
      pending: r.pending === true, basis: 'bot-log' } : checkpoint ? { none: true, basis: 'bot-log' } : { basis: 'missing' },
    attempts: journal ? summarize(journal, t0) : null, attemptsBasis: journal ? 'bot-log' : 'missing'
  }
  if (root === 'observatory' && input.at) {
    let y = 67
    while (y < 320 && name(input.at(2, y, 2)) === 'air') y++
    use.sky = { glass: name(input.at(2, 66, 2)), firstBlockedY: y < 320 ? y : null, basis: 'world' }
  }
  if (root === 'mining-base') {
    const designated = chests.find(c => c.designated)
    use.storage = { designatedChest: designated ? designated.basis === 'world' ? true : 'ledger-only' : input.chests ? false : null,
      contents: designated?.items || null, elsewhere: chests.filter(c => !c.designated).length, basis: input.chests ? 'world' : ledger ? 'ledger' : 'missing' }
  }

  const items = needed(wrong, [...samples].reverse().find(s => s.inv && Object.keys(s.inv).length)?.inv || null)
  // A wrong block in a cell is not fixed by items alone: removing it is digging, which the permit does not allow.
  items.occupiedCells = wrong.filter(c => c.kind === 'obstruction' || c.kind === 'wrong-material').length

  const out = { version: VERSION, root: step(root), mode: step(mode), gaps,
    cells: { total: expected.length, wrong: wrong.length, byKind: tally(wrong, c => c.kind), list: bounded(wrong) },
    protected: protectedCells, chests: bounded(chests, 12), items, placements, mining, lifecycle: lifecycleOut, use }
  return fit(scrub(out))
}

function summarize(journal, t0) {
  const by = new Map()
  for (const j of journal) {
    const k = [j.code, j.item || '', j.pos ? key(j.pos) : ''].join('|')
    const e = by.get(k) || { code: j.code, ...(j.item ? { item: j.item } : {}), ...(j.pos ? { pos: j.pos } : {}), ok: j.ok, n: 0, firstS: sec(j.t, t0) }
    e.n++
    e.lastS = sec(j.t, t0)
    by.set(k, e)
  }
  return bounded([...by.values()], 24)
}

// Drop internal fields, then shrink lists until the summary fits.
function scrub(o) { return JSON.parse(JSON.stringify(o, (k, v) => k.startsWith('_') ? undefined : v)) }
function fit(o) {
  for (let n = LIST; Buffer.byteLength(JSON.stringify(o)) > MAX_BYTES && n > 2; n = Math.floor(n / 2)) {
    for (const l of [o.cells.list, o.mining.digs, o.placements.offBlueprint, o.chests, o.use.attempts].filter(Boolean)) {
      if (l.items.length > n) { l.truncated = (l.truncated || 0) + l.items.length - n; l.items = l.items.slice(0, n) }
    }
  }
  if (Buffer.byteLength(JSON.stringify(o)) > MAX_BYTES) return { version: VERSION, root: o.root, mode: o.mode, error: 'too large', gaps: o.gaps }
  return o
}

// ---------------------------------------------------------------- reading files, bounded and read-only

function readSmall(file, tail = false) {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return null
    if (st.size <= FILE_BYTES) return fs.readFileSync(file, 'utf8')
    if (!tail) return null
    const fd = fs.openSync(file, 'r')
    try { const b = Buffer.alloc(FILE_BYTES); fs.readSync(fd, b, 0, FILE_BYTES, st.size - FILE_BYTES); return b.toString('utf8') } finally { fs.closeSync(fd) }
  } catch { return null }
}
function readLedger(sharedDir) {
  const dir = path.join(sharedDir, 'ledger')
  let worlds
  try { worlds = fs.readdirSync(dir) } catch { return null }
  const texts = []
  for (const w of worlds.slice(0, 4)) {
    let files = []
    try { files = fs.readdirSync(path.join(dir, w)).filter(f => f.endsWith('.jsonl')).slice(0, 4) } catch { continue }
    for (const f of files) { const t = readSmall(path.join(dir, w, f)); if (t != null) texts.push(t) }
  }
  return texts.length ? parseLedger(texts.join('\n')) : null
}
function readJournal(stateDir) {
  const dir = path.join(stateDir, 'journal')
  let files
  try { files = fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort().slice(-3) } catch { return null }
  const texts = files.map(f => readSmall(path.join(dir, f))).filter(t => t != null)
  return files.length ? parseJournal(texts) : null
}
function readJsonl(file) {
  const t = readSmall(file)
  if (t == null) return null
  return t.split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
}

// Chests in the fixture area of a saved world. Only block id counts are kept.
function chestsIn(regions) {
  const out = []
  for (let cx = -3; cx <= 2; cx++) for (let cz = -3; cz <= 2; cz++) {
    let c
    try { c = regions.chunk(cx, cz) } catch { c = null }
    for (const e of c?.block_entities || []) {
      const p = pos([e?.x, e?.y, e?.z])
      if (e?.id !== 'minecraft:chest' || !p || out.some(c => key(c.pos) === key(p))) continue
      const items = {}
      for (const it of Array.isArray(e.Items) ? e.Items : []) { const n = name(it?.id); if (n && n !== 'other') items[n] = (items[n] || 0) + (int(it.count) || 0) }
      out.push({ pos: p, items })
    }
  }
  return out
}

// Live: called by the runner after the bots and the server have stopped, before cleanup.
function collect({ trial, data, t0, expected, stats, samples, steps, lifecycle, checkpoint, worldDir, stateDir, botDir, sharedDir }) {
  const W = require('./world'), T = require('../../bench/lib/terrain')
  let wb = null, regions = null
  try {
    try { wb = W.blocks(worldDir) } catch { wb = null }
    try { regions = T.openRegions(worldDir) } catch { regions = null }
    return diagnose({ trial, data, t0, expected, stats, samples, steps, lifecycle, checkpoint,
      at: wb ? wb.at : null, chests: regions ? chestsIn(regions) : null,
      ledger: readLedger(sharedDir), journal: stateDir ? readJournal(stateDir) : null,
      safety: stateDir ? (t => t == null ? null : parseSafety(t))(readSmall(path.join(stateDir, 'safety.log'), true)) : null,
      brains: botDir ? (t => t == null ? null : parseBrains(t))(readSmall(path.join(botDir, 'join.log'), true)) : null })
  } finally { try { wb && wb.close() } catch { /* closed */ } try { regions && regions.close() } catch { /* closed */ } }
}

// Read-only, from a retained run folder (world, checkpoint, journal and safety log are gone after cleanup).
function fromRetained(runDir) {
  const result = JSON.parse(readSmall(path.join(runDir, 'result.json')) || 'null')
  const project = result?.project
  if (!project?.root || !project.mode) throw Error('not a project trial result')
  const PT = require('./project-trial')
  const sc = PT.scenario(project.root, project.mode)
  const wrongCheck = result.checks?.find(c => c.id === 'exact shell, entry and interior')
  const mined = result.checks?.find(c => c.id === 'no unapproved mining')?.detail
  const used = Object.fromEntries((result.checks || []).filter(c => /^placed \w+ once per cell$/.test(c.id) && Number.isInteger(c.detail))
    .map(c => ['minecraft:' + c.id.split(' ')[1], c.detail]))
  const samples = readJsonl(path.join(runDir, 'samples.jsonl')) || []
  // Run time zero is not stored. The first server sample is taken about 0.75 s after it; steps carry epoch times,
  // so align on the lifecycle start event (t relative, at absolute) when present.
  const start = (project.lifecycle || []).find(e => Number.isFinite(e.at) && Number.isFinite(e.t))
  const t0 = start ? start.at - start.t * 1000 : null
  return diagnose({ trial: sc.projectTrial, data: project, t0, expected: PT.cells(project.root), partialStats: true,
    wrong: wrongCheck ? (wrongCheck.ok ? [] : wrongCheck.detail?.wrong || []) : null,
    stats: mined && typeof mined === 'object' || Object.keys(used).length ? { ...(mined && typeof mined === 'object' ? { 'minecraft:mined': mined } : {}), ...(Object.keys(used).length ? { 'minecraft:used': used } : {}) } : null,
    samples, steps: readJsonl(path.join(runDir, 'steps.jsonl')) || [], lifecycle: project.lifecycle || [],
    ledger: readLedger(path.join(runDir, 'bot-shared')), brains: (t => t == null ? null : parseBrains(t))(readSmall(path.join(runDir, 'join-tail.log'))) })
}

module.exports = { VERSION, diagnose, collect, fromRetained, parseLedger, parseSafety, parseJournal, parseBrains, reason, chestsIn, MAX_BYTES }
