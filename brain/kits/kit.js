// brain/kits/kit: provision an expedition kit from the shared warehouse, and replace one lost on an expedition (issue #738, CIV-23).
// Pure logic over the same `io` as the warehouse (brain/charcoal makeIo: S.goto, S.fetch, S.store) and the shared reservation book.
// One provisioning:
//   read the kit chest (what is already there is never fetched again) -> run the warehouse restock loop with one request per loadout line,
//   in passes of at most one trip per line, until the kit is stocked or a pass makes no progress -> read the kit chest again: only that
//   read decides whether the kit is ready. The readiness clock runs from Walter's request (start or loss) to that verified read.
// Reserves: the warehouse's protected reserve ("warehouse keep") and every other consumer's reservation hold through the shared book; the
// bot's own items in its bag (its food stack, restart fuel) are never delivered or returned as warehouse stock. Irreplaceable cargo
// (shulker boxes, elytra, totems, netherite, ...) is never part of a kit: a lost kit must be replaceable. The kit chest is only ever added to.
// Repeated failures stop: two provisionings in a row that deliver nothing and leave the kit short block the kit until Walter says "kit retry".
'use strict'
const { runRestock, tally } = require('../warehouse/restock')

const DEFAULTS = { maxPasses: 6 }
const MAX_FAILS = 2
const KEEP_HISTORY = 10
const PRESET = [{ item: 'bread', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }]
// cargo that cannot be replaced from a settlement warehouse: never fetched for a kit (it would be lost with the next one)
const IRREPLACEABLE = /(^|_)shulker_box$|^elytra$|^totem_of_undying$|^netherite_|^enchanted_golden_apple$|^dragon_(egg|head|breath)$|^nether_star$|^beacon$|^trident$|^heavy_core$|^mace$|_smithing_template$|^enchanted_book$|^conduit$|^heart_of_the_sea$|^recovery_compass$/
const CATEGORIES = [
  ['food', /^(bread|baked_potato|carrot|golden_carrot|apple|potato|pumpkin_pie|cookie|melon_slice|sweet_berries|beetroot|dried_kelp|cooked_[a-z_]+|[a-z_]+_stew|beetroot_soup)$/],
  ['tools', /_(pickaxe|axe|shovel|sword|hoe)$|^(shears|flint_and_steel|bow|crossbow|arrow|shield|bucket|water_bucket|fishing_rod|compass|clock)$/],
  ['light', /^(torch|soul_torch|lantern|soul_lantern|glowstone|sea_lantern|shroomlight|jack_o_lantern)$/],
  ['blocks', /^(cobblestone|cobbled_deepslate|stone|dirt|netherrack|deepslate|andesite|diorite|granite|tuff|stone_bricks|ladder|scaffolding|[a-z_]+_planks|[a-z_]+_log)$/]
]
const category = (item) => (CATEGORIES.find(([, re]) => re.test(item)) || ['other'])[0]
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const keyOf = (p) => p.join(',')
const KIT = 'kit:'
// a job that packs a kit through this loop reserves under its own request prefix, and a restart releases only the holds with that prefix
const ownsHoldWith = (prefix) => (hold) => String(hold.request || '').startsWith(prefix)
const ownsKitHold = ownsHoldWith(KIT)

// -> { kitChest, loadout: [{ item, count, category }], refused: [{ item, why }], maxPasses }
function normalizeKit(c = {}) {
  const byItem = new Map(), refused = []
  for (const l of c.loadout || []) {
    const item = String((l && l.item) || '').toLowerCase(), count = Math.floor(Number(l && l.count))
    if (!/^[a-z0-9_]+$/.test(item) || !(count > 0)) continue
    if (IRREPLACEABLE.test(item)) { refused.push({ item, why: 'irreplaceable cargo is never part of a kit' }); continue }
    byItem.set(item, { item, count, category: category(item) })
  }
  return { kitChest: isPos(c.kitChest) ? c.kitChest : null, loadout: [...byItem.values()], refused, maxPasses: Math.max(1, Math.floor(Number(c.maxPasses) || DEFAULTS.maxPasses)) }
}

// a provisioning request (Walter's start, or a reported loss): the readiness clock starts here and stops at the verified read of a full kit.
// A request still open (short, interrupted) keeps its clock; a loss reported meanwhile makes it a replacement.
function openRequest(st, reason, now = Date.now) {
  if (!st.prov) st.prov = { n: (st.n = (st.n || 0) + 1), reason, requestedAt: now(), attempts: 0 }
  else if (reason === 'replacement') st.prov.reason = reason
  return st.prov
}
// Walter lifts a block (he restocked the warehouse or changed the kit)
function unblock(st) { st.blocked = null; st.failures = 0 }

// st: persisted state, updated in place: { prov: { n, reason, requestedAt, attempts }, restock (the warehouse loop's own run state), failures, blocked, history, n }
// source: the warehouse's named chests and protected reserve ({ warehouse, keep }), read when the run starts
// holdPrefix: the request prefix of this job's reservations in the shared book (default kit:, the expedition kit job; brain/endprep uses end:)
async function runKit(io, config, st, { book, by, source = {}, save = () => {}, log = () => {}, now = Date.now, holdPrefix = KIT } = {}) {
  const cfg = normalizeKit(config)
  st.history = st.history || []
  st.failures = st.failures || 0
  if (st.blocked) return { status: 'blocked', why: st.blocked }
  const prov = openRequest(st, 'start', now)
  const quit = (status, why) => { save(); return { status, why, prov: { ...prov } } }
  if (!cfg.kitChest) return quit('not-configured', 'name the kit chest first: "kit chest X Y Z"')
  if (!cfg.loadout.length) return quit('not-configured', 'the loadout is empty: "kit add ITEM N" or "kit preset"')
  const warehouse = (source.warehouse || []).filter(isPos).filter(p => keyOf(p) !== keyOf(cfg.kitChest))
  if (!warehouse.length) return quit('not-configured', 'the warehouse has no chests to take from: "warehouse chest X Y Z"')
  prov.attempts++
  st.restock = st.restock || {}
  const totals = () => ({ ...(st.restock.totals || { taken: 0, delivered: 0, returned: 0, lost: 0 }) })
  const t0 = totals()

  // the bot's own items of each kit line: what the bag holds beyond what it carries for the warehouse (an earlier, interrupted run)
  const carried = (item) => (st.restock.carry || []).filter(c => c.item === item).reduce((a, c) => a + c.n, 0)
  const items = new Set([...cfg.loadout, ...(st.restock.carry || [])].map(line => line.item))
  const own = {}
  for (const item of items) {
    const cargo = carried(item)
    const protectedCount = cargo ? st.restock.own?.[item] || 0 : 0
    own[item] = Math.max(protectedCount, io.count(item) - cargo)
  }
  st.restock.own = own

  const finish = (status, why, lines = [], passes = 0) => {
    const t1 = totals()
    const moved = Object.fromEntries(['taken', 'delivered', 'returned', 'lost'].map(k => [k, (t1[k] || 0) - (t0[k] || 0)]))
    const at = now()
    const rec = { n: prov.n, kitChest: cfg.kitChest, reason: prov.reason, attempt: prov.attempts, requestedAt: prov.requestedAt, finishedAt: at, status, why, passes, ...moved, lines }
    if (status === 'ready') {
      rec.readinessMs = at - prov.requestedAt
      st.failures = 0; st.prov = null
    } else if (moved.delivered > 0) st.failures = 0
    else if (++st.failures >= MAX_FAILS) { st.blocked = `${st.failures} provisionings in a row delivered nothing: ${why}`; rec.status = status = 'blocked'; rec.why = why = st.blocked }
    st.history.push(rec); while (st.history.length > KEEP_HISTORY) st.history.shift()
    save()
    return { status, why, record: rec, own }
  }

  io.checkpoint()
  if (!(await io.goto(cfg.kitChest, 'kit chest'))) return finish('unreachable', 'cannot reach the kit chest')
  const first = await io.readChest(cfg.kitChest)
  if (!first || first.error) return finish('unreachable', `kit chest: ${first ? first.error : 'no read'}`)
  const before = Object.fromEntries(cfg.loadout.map(l => [l.item, tally(first, l.item)]))

  const ownsHold = ownsHoldWith(holdPrefix)
  const requests = cfg.loadout.map(l => ({ id: holdPrefix + l.item, chest: cfg.kitChest, item: l.item, level: l.count }))
  let passes = 0, last = null
  while (passes < cfg.maxPasses) {
    io.checkpoint()
    passes++
    const d0 = totals().delivered
    last = await runRestock(io, { warehouse, keep: source.keep || {}, requests, maxTrip: 64 }, st.restock,
      { book, by, save, log, keepBag: (item) => own[item] || 0, ownsHold })
    if (last.status === 'stocked' || totals().delivered <= d0) break
  }

  // verification: the kit chest read back, whatever the loop reported
  io.checkpoint()
  const whyOf = (item) => { const r = last && (last.results || []).find(x => x.item === item); return r ? r.why : '' }
  if (!(await io.goto(cfg.kitChest, 'kit chest'))) return finish('unreachable', 'cannot reach the kit chest to verify it', [], passes)
  const read = await io.readChest(cfg.kitChest)
  if (!read || read.error) return finish('unreachable', `kit chest: ${read ? read.error : 'no read'}`, [], passes)
  const lines = cfg.loadout.map(l => ({ item: l.item, category: l.category, want: l.count, before: before[l.item], after: tally(read, l.item) }))
  const short = lines.filter(l => l.after < l.want)
  if (!short.length) return finish('ready', `the kit chest holds the whole loadout (${lines.map(l => `${l.after} ${l.item}`).join(', ')})`, lines, passes)
  return finish('short', short.map(l => `${l.item} ${l.after}/${l.want}${whyOf(l.item) ? ` (${whyOf(l.item)})` : ''}`).join('; '), lines, passes)
}

module.exports = { runKit, normalizeKit, openRequest, unblock, category, IRREPLACEABLE, PRESET, DEFAULTS, MAX_FAILS, ownsKitHold, ownsHoldWith }
