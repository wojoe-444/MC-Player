// Solo field work. The signed-off plot is the envelope. No terrain clearing, chest searches or implicit workstations.
'use strict'
const valid = a => Array.isArray(a) && a.length === 3 && a.every(Number.isSafeInteger)
const air = b => b && ['air', 'cave_air', 'void_air'].includes(b.name)
const requireThat = (ok, why) => { if (!ok) throw new Error(why) }
const physical = n => !!n?.site && ['observatory solo v1', 'mining-base solo v1'].includes(n.site.label)

// Focus only changes order. The isolated world's no-mining rule lasts through
// failed loads, permit withdrawal and the gap between verification and shutdown.
function trial() {
  return process.env.OFFLINE_PROJECT_TRIAL === '1' && process.env.BENCH_NAME === 'OzoOffline' &&
    process.env.BOT_WORLD_ID?.startsWith('offline:')
}

// These routines can dig, use arbitrary containers, reclaim stations or launch
// builders with their own movement rules. A field permit authorizes none of that.
const separateJobs = new Set([
  'wood', 'wood-stock', 'stone', 'coal', 'iron', 'pursue', 'tool-kit', 'iron-smelt',
  'restock', 'reset-restock', 'reset-chest', 'storage', 'storage-room', 'stash', 'discard',
  'move-home', 'grove', 'farm', 'seeds', 'harvest', 'tend', 'tidy', 'close-stairs',
  'light-home', 'light-mine', 'torch-spacing', 'site-work', 'schematic-build',
  'mob-farm', 'mob-farm-build', 'mob-farm-repair', 'mob-farm-light', 'retry-explore', 'mission-home'
])

// Today's bag and the actual cells, never checkpoint percentages. An unloaded
// site keeps its full bill. A crafted chest replaces eight planks in that bill.
function supplies(S, roots) {
  const bill = {}
  // An isolated trial without a readable active graph has no reliable surplus.
  if (!roots.length && trial()) {
    for (const item of ['oak_log', 'oak_planks', 'cobblestone', 'sand', 'coal', 'glass', 'chest', 'raw_iron']) bill[item] = S.count(item)
    return bill
  }
  for (const n of roots) {
    const origin = S.v(...n.site.pos)
    const view = S.bot.game.dimension === 'overworld' && inspect(S, n.id, origin)
    for (const c of view?.missing || blueprint(n.id, origin)) bill[c.item] = (bill[c.item] || 0) + 1
    if (n.id === 'mining-base') bill.raw_iron = 1
  }
  const wood = (bill.oak_planks || 0) + (bill.chest && !S.count('chest') ? 8 : 0)
  bill.oak_planks = wood
  bill.oak_log = Math.ceil(Math.max(0, wood - S.count('oak_planks')) / 4)
  bill.sand = Math.max(0, (bill.glass || 0) - S.count('glass'))
  bill.coal = Math.ceil(bill.sand / 8)
  return bill
}

// Back-to-front canopy, then two wall courses. A pre-existing solid backing at (2,2,depth)
// gives the first overhead click a visible face without scaffolding or jumping.
function blueprint(root, origin) {
  const mine = root === 'mining-base', depth = mine ? 4 : 6, width = mine ? 4 : 5
  const cells = []
  function add(x, y, z, item, sx, sz) {
    const pos = origin.offset(x, y, z)
    const stand = y === 2 ? origin.offset(x, 0, z)
      : origin.offset(Math.max(1, Math.min(width - 2, x)), 0, Math.max(1, Math.min(depth - 2, z)))
    cells.push({ pos, stand, item, node: mine && item !== 'cobblestone' ? 'storage-room' : root,
      ref: y === 2 ? origin.offset(sx, 2, sz) : pos.offset(0, -1, 0) })
  }
  let timber = mine ? 0 : 8
  for (let z = depth - 1; z >= (mine ? 1 : 0); z--) {
    for (const x of mine ? [2, 1] : [2, 1, 3, 0, 4]) {
      if (!mine && (x === 0 || x === 4) && (z === 0 || z === depth - 1)) continue
      const glass = !mine && x > 0 && x < 4 && z > 0 && z < depth - 1
      add(x, 2, z, glass ? 'glass' : mine || timber-- > 0 ? 'oak_planks' : 'cobblestone',
        x + Math.sign(2 - x), x === 2 ? z + 1 : z)
    }
  }
  for (let y = 0; y < 2; y++) for (let z = depth - 1; z >= 0; z--) for (let x = 0; x < width; x++) {
    if (x && x < width - 1 && z && z < depth - 1) continue
    if (x === 2 && z === 0) continue
    add(x, y, z, mine && x === 0 && z === 0 ? 'oak_planks' : 'cobblestone')
  }
  // From inside, the two adjacent walls would hide a corner's support.
  const rank = c => c.pos.y === origin.y + 2 ? -1 : 2 * (c.pos.y - origin.y) +
    Number(!([0, width - 1].includes(c.pos.x - origin.x) && [0, depth - 1].includes(c.pos.z - origin.z)))
  cells.sort((a,b) => rank(a) - rank(b))
  if (mine) {
    add(1, 0, 2, 'chest')
    cells.at(-1).stand = origin.offset(2, 0, 2)
  }
  return cells
}

function inspect(S, root, origin) {
  const cells = blueprint(root, origin), missing = [], structures = {}
  let conflict = null
  for (const c of cells) {
    const b = S.block(c.pos)
    if (!b) return null
    if (b.name !== c.item) {
      missing.push(c)
      if (!air(b)) conflict = 'occupied cell ' + c.pos
    }
  }
  for (const node of new Set(cells.map(c => c.node))) {
    const own = cells.filter(c => c.node === node)
    const left = missing.filter(c => c.node === node)
    const remaining = {}
    for (const c of own) remaining[c.item] = 0
    for (const c of left) remaining[c.item]++
    if (node === 'storage-room') remaining.oak_planks += remaining.chest * 8
    structures[node] = { state: left.length ? 'partial' : 'complete', pct: 100 * (1 - left.length / own.length), remaining }
  }
  if (missing.length) structures[root].state = 'partial'
  return { structures, missing, conflict, origin }
}

function make(G, S, context, api) {
  const strategy = process.env.OFFLINE_PROJECT_ARM && require('./projectstrategy').offline(S, api)
  const pending = new Error('project proposal pending')
  function choose(kind, options, target) {
    if (!strategy || options.length < 2) return options[0]
    const index = strategy.choose(kind, options.map(o => o.stand || o), target)
    if (index === null) throw pending
    return options[index]
  }
  const bot = S.bot
  const allowed = p => !S.inZone || S.inZone(p)
  const safe = () => bot.entity && bot.health >= 16 && bot.food >= 14 && S.foodPoints() >= 6 &&
    !S.aborted() && !S.isNight() && bot.time.timeOfDay >= 1800 && bot.time.timeOfDay < 11500 &&
    !S.hostilesNear().length && S.freeSlots() >= 2 && bot.heldItem?.name !== 'lava_bucket' &&
    !G.steps?.find(s => s.id === 'whimsy')?.need()
  const current = () => process.env.AUTOPILOT_PROJECT_EXECUTE === 'on' && safe() && context()
  const step = { id: 'project-solo', budget: 75000,
    need() { try { return !!current() } catch { return false } },
    async run() {
      try {
        const job = current()
        if (!job) return false
        G.stepWhy = await work(job)
        return true
      } catch (e) {
        if (e === pending) { G.stepWhy = e.message; return true }
        if (S.isAbort(e) || e.name === 'StepTimeout') throw e
        G.stepWhy = 'project: ' + e.message
        return false
      }
    }
  }
  async function work(job) {
    const { root, permit, origin, key } = job
    requireThat(allowed(origin), 'site outside work zone')
    function check() {
      S.check()
      const j = current()
      requireThat(j && j.key === key, 'interrupted or permission changed')
      return j
    }
    function available(item, node, j = check()) {
      const a = j.alloc
      return S.count(item) - (a.byItem[item] || 0) + (a.holds[node]?.[item] || 0)
    }
    // A survey or tool swap can outlive the shortage. The permit alone is
    // never a reason to cut another block.
    function shortage(item, j) {
      if (!j.view || j.view.conflict) return false
      const left = j.view.structures[root].remaining
      if (item === 'cobblestone') return left.cobblestone > available(item, root, j)
      if (item === 'oak_log') {
        const node = root === 'mining-base' ? 'storage-room' : root
        const wood = j.view.structures[node].remaining
        const chest = wood.chest && available('chest', node, j) > 0
        return wood.oak_planks > available('oak_planks', node, j) + (chest ? 8 : 0) &&
          available(item, undefined, j) < 1
      }
      const glass = left.glass - available('glass', root, j)
      return (item === 'sand' ? glass : Math.ceil(glass / 8)) > available(item, 'glass', j)
    }
    async function walk(p, range = 0) {
      if (strategy) {
        check()
        requireThat(allowed(p), 'outside work zone')
        // Same observation stop for every arm. No future route or intervention data.
        const start = bot.entity.position.floored()
        if (p.x - start.x > 24) await leg(start.offset(20,0,0), 0)
        const here = bot.entity.position.floored()
        const b = p.x - here.x >= 6 && S.block(here.offset(3,0,0))
        if (b?.boundingBox === 'block' && S.canSee(b)) {
          const sides = [-3,3].map(d => here.offset(0,0,d)).filter(q => allowed(q) &&
            air(S.block(q)) && air(S.block(q.offset(0,1,0))) && S.block(q.offset(0,-1,0))?.boundingBox === 'block')
          if (sides.length === 2) await leg(choose('route', sides, p), 0)
        }
      }
      await leg(p, range)
    }
    async function leg(p, range) {
      check()
      requireThat(allowed(p), 'outside work zone')
      const goal = range ? new S.goals.GoalNear(p.x, p.y, p.z, range) : new S.goals.GoalBlock(p.x, p.y, p.z)
      if (!goal.isEnd(bot.entity.position.floored())) {
        const r = await S.goto(goal, { dig: false, escalate: false, ms: 15000, maxMs: 18000 })
        requireThat(r?.ok && goal.isEnd(bot.entity.position.floored()), 'no safe route to ' + p)
      }
      check()
    }
    function visible(p, name) {
      if (!allowed(p) || S.eye().distanceTo(p.offset(.5, .5, .5)) > 4.5) return false
      const b = S.block(p)
      return b?.name === name && S.canSee(b) && b
    }
    async function station(coords, name) {
      requireThat(valid(coords), 'needs dedicated ' + name)
      const p = S.v(...coords)
      if (!visible(p, name)) await walk(p, 2)
      const b = visible(p, name)
      requireThat(b, 'cannot see ' + name)
      return b
    }
    async function gather(item) {
      const name = ({ cobblestone: 'stone', coal: 'coal_ore' })[item] || item
      const coords = permit.sources?.[name]
      requireThat(Array.isArray(coords) && coords.length <= 256 && coords.every(valid), 'needs approved ' + name)
      const points = coords.map(a => S.v(...a))
      // Only the human-designated surface patches. A location is a hint, never evidence of a block.
      const eligible = p => visible(p, name) && !S.noDigAt(p, name) && !S.isEstablished?.(S.block(p)) &&
        p.y >= Math.floor(bot.entity.position.y) && air(S.block(p.offset(0, 1, 0)))
      const find = () => strategy ? choose('source', points.filter(eligible).slice(0,4), origin) : points.find(eligible)
      let p = find()
      if (!p && valid(permit.survey?.[name])) {
        const survey = S.v(...permit.survey[name])
        // From right beside the first log its neighbour may be occluded.
        if (strategy) { await walk(survey.offset(-1,0,0)); p = find() }
        if (!p) { await walk(survey); p = find() }
      }
      requireThat(p, 'no visible approved ' + name)
      if (bot.entity.position.distanceTo(p) > 2.5) await walk(p, 2)
      const b = visible(p, name)
      requireThat(b && !S.noDigAt(p, name) && air(S.block(p.offset(0, 1, 0))) && await S.equipFor(b), 'unsafe harvest')
      requireThat(shortage(item, check()), 'shortage changed')
      const before = S.count(item)
      requireThat(visible(p, name) && p.y >= Math.floor(bot.entity.position.y) &&
        air(S.block(p.offset(0, 1, 0))) &&
        (!b.canHarvest || b.canHarvest(bot.heldItem?.type ?? null)) &&
        !S.noDigAt(p, name) && !S.isEstablished?.(b) && bot.canDigBlock(b), 'lost harvest target')
      await bot.dig(b, true)
      await S.wait(450)
      if (S.count(item) <= before) await walk(p)
      await S.wait(350)
      requireThat(S.count(item) > before && S.block(p)?.name !== name, 'drop not recovered')
      return 'harvested ' + item
    }
    async function craft(item, input, amount, yieldCount, node) {
      const table = item === 'chest' ? await station(permit.table, 'crafting_table') : null
      const id = name => bot.registry.itemsByName[name].id
      const recipe = bot.recipesFor(id(item), null, 1, table).find(r =>
        r.result.count === yieldCount && r.delta.some(d => d.id === id(input) && d.count === -amount) &&
        r.delta.every(d => d.count >= 0 || d.id === id(input)))
      requireThat(recipe && available(input, node) >= amount, 'no unreserved recipe')
      const before = S.count(item), used = S.count(input)
      await bot.craft(recipe, 1, table)
      requireThat(S.count(item) === before + yieldCount && S.count(input) === used - amount, 'craft delta mismatch')
      return 'crafted ' + item
    }
    async function glass(n) {
      const furnace = await station(permit.furnace, 'furnace')
      const f = await bot.openFurnace(furnace)
      let need, change
      try {
        await S.wait(300)
        check()
        const input = f.inputItem(), fuel = f.fuelItem(), out = f.outputItem()
        requireThat((!input || input.name === 'sand') && (!fuel || fuel.name === 'coal') &&
          (!out || out.name === 'glass'), 'foreign furnace contents')
        if (out) {
          change = ['glass', S.count('glass') + out.count]
          await f.takeOutput()
        } else if (input && (fuel || f.fuel > 0 || f.progress > 0 || furnace.getProperties?.().lit === true)) {
          // One normal smelt takes ten seconds. Yield to survival checks while waiting
          // and avoid tripping the scheduler's four-identical-inventories loop guard.
          for (let i = 0; i < 12 && !f.outputItem(); i++) { await S.wait(1000); check() }
          return 'smelting sand'
        } else if (!input && available('sand', 'glass') < n) need = 'sand'
        else if (!fuel && !f.fuel && available('coal', 'glass') < Math.ceil(n / 8)) need = 'coal'
        else if (!input) {
          change = ['sand', S.count('sand') - n]
          await f.putInput(bot.registry.itemsByName.sand.id, null, n)
        } else {
          const qty = Math.ceil(input.count / 8)
          requireThat(available('coal', 'glass') >= qty, 'coal held elsewhere')
          change = ['coal', S.count('coal') - qty]
          await f.putFuel(bot.registry.itemsByName.coal.id, null, qty)
        }
      } finally { f.close() }
      if (need) return gather(need)
      await S.wait(200)
      requireThat(S.count(change[0]) === change[1], 'furnace delta mismatch')
      return 'checked furnace transfer ' + change[0]
    }
    function support(c, eye) {
      const ref = S.block(c.ref), face = c.pos.minus(c.ref)
      if (ref?.boundingBox !== 'block' || /chest|furnace|barrel|table|door|button|shulker/.test(ref.name)) return
      const point = c.ref.offset(.5, .5, .5).plus(face.scaled(.5))
      const ray = point.minus(eye)
      if (ray.norm() > 4.5 || ray.dot(face) >= 0) return
      const hit = bot.world.raycast(eye, ray.normalize(), 4.5)
      if (hit?.position.equals(c.ref) && hit.intersect.distanceTo(point) < .02) return ref
    }
    function stance(c, feet) {
      const p = feet.floored(), x = p.x - origin.x, z = p.z - origin.z
      const roof = c.pos.y === origin.y + 2
      // Stay inside the perimeter once walls start. Keep the doorway and
      // the path to it open, including when adding storage.
      const inset = roof ? 0 : 1
      if (p.y !== origin.y || x < inset || z < inset || x >= (mine ? 4 : 5) - inset ||
        z >= (mine ? 4 : 6) - inset || !allowed(p)) return false
      if (!roof && Math.abs(feet.x - c.pos.x - .5) < .8 && Math.abs(feet.z - c.pos.z - .5) < .8) return false
      return air(S.block(p)) && air(S.block(p.offset(0,1,0))) && S.block(p.offset(0,-1,0))?.boundingBox === 'block'
    }
    async function place(c) {
      const roof = c.pos.y === origin.y + 2
      if (!stance(c, bot.entity.position) || !support(c, S.eye())) {
        // Work the spine from the front, then each wing from its outer
        // edge. The centre can see most of both wall courses.
        const side = Math.sign(c.pos.x - origin.x - 2)
        const edge = mine ? 1 : 2
        const shared = roof ? origin.offset(2 + edge * side, 0, side ? 2 : Math.max(0, c.pos.z - origin.z - 3))
          : origin.offset(2,0,2)
        const feet = shared.offset(.5,0,.5)
        if (stance(c, feet) && support(c, feet.offset(0,1.62,0))) await walk(shared)
        // A path goal only promises the square. Check the actual eye again.
        if (!stance(c, bot.entity.position) || !support(c, S.eye())) {
          requireThat(stance(c, c.stand.offset(.5,0,.5)), 'unsafe stand for ' + c.pos)
          await walk(c.stand)
        }
      }
      const it = bot.inventory.items().find(i => i.name === c.item)
      requireThat(it, 'missing ' + c.item)
      await bot.equip(it, 'hand')
      const before = S.count(c.item)
      requireThat(available(c.item, c.node) > 0 && bot.heldItem?.name === c.item &&
        allowed(c.pos) && air(S.block(c.pos)) && !S.noDigAt(c.pos, c.item), 'cell or inventory changed')
      const ref = support(c, S.eye()), face = c.pos.minus(c.ref)
      requireThat(stance(c, bot.entity.position) && ref, 'no visible support for ' + c.pos)
      if (c.item === 'chest') requireThat([[1,0],[-1,0],[0,1],[0,-1]].every(([x,z]) =>
        S.block(c.pos.offset(x,0,z))?.name !== 'chest'), 'would join another chest')
      await bot.placeBlock(ref, face)
      await S.wait(200)
      requireThat(S.block(c.pos)?.name === c.item && S.count(c.item) === before - 1, 'placement delta mismatch')
      return 'placed ' + c.item + ' at ' + c.pos
    }
    async function use() {
      const inside = origin.offset(2, 0, 2)
      await walk(inside)
      const mine = root === 'mining-base', target = mine ? inside.offset(-1, 0, 0) : inside.offset(0, 2, 0)
      const aim = mine ? target.offset(.5, .5, .5) : S.eye().offset(0, 2, 0)
      await bot.lookAt(aim, true)
      const proof = { at: job.now(), pos: [inside.x, inside.y, inside.z], got: 0 }
      check()
      if (mine) {
        requireThat(valid(permit.storage) && S.v(...permit.storage).equals(target), 'needs dedicated project storage')
        const chest = visible(target, 'chest')
        requireThat(chest, 'no visible storage')
        const ore = 'raw_iron'
        const count = w => w.containerItems().filter(i => i.name === ore).reduce((n,i) => n + i.count, 0)
        const qty = S.count(ore)
        const prior = job.deposit
        const bagBefore = prior?.pending ? prior.bagBefore : qty
        const w = await bot.openContainer(chest)
        let before
        try {
          requireThat(w.inventoryStart === 27, 'needs own single chest')
          before = prior?.before ?? count(w)
          const unchanged = count(w) === before && qty === bagBefore
          if (!prior || (prior.pending && unchanged)) {
            requireThat(available(ore) > 0, 'needs unreserved raw iron')
            requireThat(check().prepareDeposit(before, bagBefore), 'cannot checkpoint deposit')
            await w.deposit(bot.registry.itemsByName[ore].id, null, 1)
          }
        } finally { w.close() }
        check()
        requireThat(visible(target, 'chest') && (prior?.got === 1 || S.count(ore) === bagBefore - 1), 'deposit not confirmed')
        const again = await bot.openContainer(chest)
        try {
          requireThat(count(again) === before + 1, 'ore not present on reopen')
          proof.before = before
          proof.got = 1
        } finally { again.close() }
      }
      // A separate run (or a restart) cannot credit the unsampled interval.
      check().start()
      for (let i = 0; i <= 12; i++) {
        const j = check()
        requireThat(j.view && !j.view.missing.length && bot.entity.position.floored().equals(inside), 'inspection interrupted')
        if (!mine) {
          requireThat(bot.entity.pitch > Math.PI / 2 - .01, 'not looking up')
          const eye = S.eye(), ray = S.v(0, 1, 0)
          requireThat(bot.world.raycast(eye, ray, 4.5)?.position.equals(target), 'roof obscured')
          // Follow the actual sight line through the glass until sky, obstruction or unknown terrain.
          const ceiling = bot.game.minY + bot.game.height
          requireThat(Number.isFinite(ceiling) && ceiling > target.y + 1, 'unknown sky height')
          proof.roof = [target.x, target.y, target.z]
          proof.skyY = ceiling
          proof.weather = bot.isRaining ? 'rain' : 'clear'
          for (let y = target.y + 1; y < ceiling; y++) {
            const b = S.block(S.v(target.x, y, target.z))
            requireThat(b, 'sky not loaded')
            if (!air(b)) { j.record({ ...proof, skyOpen: false }); return 'sky blocked' }
          }
          proof.skyOpen = true
          proof.got = 1
        } else requireThat(visible(target, 'chest'), 'lost storage')
        if (j.record(proof)) return 'verified ' + root
        await S.wait(1000)
      }
      return 'warming ' + root
    }
    let view = job.view
    if (!view) { await walk(origin, 4); view = check().view }
    requireThat(view && !view.conflict, view?.conflict || 'site unloaded')
    if (!view.missing.length) return use()
    const mine = root === 'mining-base', node = mine ? 'storage-room' : root
    const wood = view.structures[node].remaining
    const planks = wood.oak_planks - (wood.chest && available('chest', node) > 0 ? 8 : 0)
    if (available('oak_planks', node) < planks) return available('oak_log') > 0
      ? craft('oak_planks', 'oak_log', 1, 4) : gather('oak_log')
    if (wood.chest && available('chest', node) < 1) return craft('chest', 'oak_planks', 8, 1, node)
    const left = view.structures[root].remaining
    if (available('cobblestone', root) < left.cobblestone) return gather('cobblestone')
    const deficit = mine ? 0 : left.glass - available('glass', root)
    if (deficit > 0) return glass(deficit)
    const first = view.missing[0]
    if (strategy && first.pos.y === origin.y + 2) {
      const ready = view.missing.filter(c => c.pos.y === first.pos.y && allowed(c.pos) &&
        S.block(c.ref)?.boundingBox === 'block' && available(c.item, c.node) > 0).slice(0,4)
      if (ready[0] === first) return place(choose('roof', ready, origin))
    }
    if (!strategy && first.pos.y === origin.y + 2) {
      // Finish each support column before extending it. Within a wing,
      // start far away so near tiles don't hide the next side face.
      const column = [2,1,0,3,4].map(x => origin.x + x)
      const roof = view.missing.filter(c => c.pos.y === first.pos.y)
      const order = c => column.indexOf(c.pos.x)
      const distance = c => Math.abs(c.pos.z - origin.z - 2)
      roof.sort((a,b) => order(a) - order(b) || (order(a) && distance(b) - distance(a)))
      return place(roof[0])
    }
    return place(first)
  }
  return step
}
module.exports = { make, inspect, physical, blueprint, trial, separateJobs, supplies }
