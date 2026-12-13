// brain/coord plan (issue #739) and brain/warehouse book (issue #733) shared by two real Node processes through temporary files: competing claims,
// competing reservations without double spending, and handoff after an interruption and after a crash. Offline and serial: no Minecraft, no
// server, no bots, no live data. Each worker process has its own fixed clock; outcomes are asserted as invariants that hold for every
// interleaving of the two processes.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { openPlan } = require('../brain/coord/plan')
const { openBook } = require('../brain/warehouse/book')

const WORKER = path.join(__dirname, 'coord-book.worker.js')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-book-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* the os cleans it */ } })

const NOW = 1_000_000
const MINUTE = 60 * 1000
const CHEST = [8, 64, 0]
let folders = 0

function setup() {
  const dir = path.join(TMP, `run-${++folders}`)
  fs.mkdirSync(dir, { recursive: true })
  const files = { planFile: path.join(dir, 'settlement-plan.json'), bookFile: path.join(dir, 'warehouse-book.json'), start: path.join(dir, 'start') }
  const clock = { at: NOW }
  return { ...files, clock, plan: openPlan(files.planFile, { now: () => clock.at }), book: openBook(files.bookFile, { now: () => clock.at }) }
}

function runWorker(spec) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify(spec)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { reject(new Error(`worker ${spec.by} exited ${code}: ${err || out}`)) } })
  })
}

async function race(shared, specs) {
  const running = specs.map(spec => runWorker({ ...shared, ...spec }))
  await new Promise(resolve => setTimeout(resolve, 300))
  fs.writeFileSync(shared.start, 'go')
  return Promise.all(running)
}

function addTarget(plan, item) {
  return plan.setTarget({ job: 'restock', item, chest: CHEST, level: 32 }, 'walter').id
}

test('competing claims: two processes claim the same six targets at once in opposite orders; every target has exactly one holder', async () => {
  const world = setup()
  const targets = ['bread', 'carrot', 'potato', 'beetroot', 'apple', 'cookie'].map(item => addTarget(world.plan, item))
  const readSeq = world.plan.seq()
  const shared = { role: 'claimAll', planFile: world.planFile, bookFile: world.bookFile, start: world.start, now: NOW, readSeq }
  const [ozo, smeo] = await race(shared, [{ by: 'ozo', targets }, { by: 'smeo', targets: [...targets].reverse() }])
  assert.notStrictEqual(ozo.pid, smeo.pid, 'two separate processes')

  for (const target of targets) {
    const answers = [ozo, smeo].map(bot => bot.claims.find(each => each.target === target))
    assert.strictEqual(answers.filter(answer => answer.ok).length, 1, `exactly one process wins ${target}`)
    const loser = answers.find(answer => !answer.ok)
    assert.match(loser.why, /is working it/, 'the loser is told who holds it')
  }
  const live = world.plan.claims()
  assert.strictEqual(live.length, targets.length, 'one live claim per target in the shared file')
  assert.strictEqual(new Set(live.map(claim => claim.target)).size, targets.length, 'no target is claimed twice')
  const wonByOzo = ozo.claims.filter(answer => answer.ok).map(answer => answer.target)
  assert.deepStrictEqual(world.plan.claims('ozo').map(claim => claim.target).sort(), wonByOzo.sort(), 'the file agrees with what each process was told')
})

test('no double spend: two processes reserve and take one bread at a time from one chest of 40 above a reserve of 8; together they take exactly 32', async () => {
  const world = setup()
  const readSeq = world.book.seq()
  const shared = { role: 'drain', planFile: world.planFile, bookFile: world.bookFile, start: world.start, now: NOW, item: 'bread', chest: CHEST, count: 40, keep: 8, readSeq }
  const [farm, kit] = await race(shared, [{ by: 'ozo', request: 'farm' }, { by: 'smeo', request: 'kit' }])

  const taken = [...farm.taken, ...kit.taken]
  assert.strictEqual(taken.reduce((sum, hold) => sum + hold.taken, 0), 32, 'every bread above the reserve is taken once, and no more')
  assert.strictEqual(new Set(taken.map(hold => hold.id)).size, taken.length, 'no hold is handed out twice')
  assert.ok(taken.every(hold => hold.taken === 1 && hold.state === 'carried'))
  const recorded = world.book.holds()
  assert.strictEqual(recorded.length, 32, 'the shared file holds every take of both processes')
  assert.strictEqual(recorded.reduce((sum, hold) => sum + hold.taken, 0), 32)
  const again = world.book.reserve({ by: 'walter', request: 'check', item: 'bread', want: 40, reads: [{ chest: CHEST, count: 40, seq: readSeq }], keep: 8 })
  assert.strictEqual(again.holds.length, 0, 'the stale read of 40 cannot be spent again, nor the reserve')
})

test('handoff after an interruption: one process releases its claim and returns unused stock; the other refuses its stale read, re-reads and takes over', async () => {
  const world = setup()
  const target = addTarget(world.plan, 'bread')
  const staleReadSeq = world.plan.seq()
  const files = { role: 'batch', planFile: world.planFile, bookFile: world.bookFile, now: NOW, target, item: 'bread', chest: CHEST }

  const first = await runWorker({ ...files, by: 'ozo', count: 20, want: 8, take: true, deliver: 3, interrupt: true })
  assert.ok(first.claim.ok, 'ozo claims the target')
  assert.deepStrictEqual(first.released.map(claim => claim.id), [first.claim.claim.id], 'the interruption releases the claim at once')
  assert.strictEqual(first.holds[0].state, 'closed')
  assert.deepStrictEqual([first.holds[0].taken, first.holds[0].delivered, first.holds[0].returned], [8, 3, 5], 'unused bread goes back to the chest')

  const second = await runWorker({ ...files, by: 'smeo', staleReadSeq, count: 17, want: 20, take: true })
  assert.strictEqual(second.stale.ok, false)
  assert.strictEqual(second.stale.stale, true, 'a read from before the handoff is refused')
  assert.ok(second.claim.ok, 'after re-reading, smeo holds the target')
  assert.strictEqual(second.holds.reduce((sum, hold) => sum + hold.taken, 0), 17, 'smeo spends what is in the chest now, including what ozo returned')

  const delivered = world.book.holds().reduce((sum, hold) => sum + hold.delivered, 0)
  assert.strictEqual(delivered, 20, 'the 20 bread were delivered once between the two processes')
  assert.deepStrictEqual(world.plan.claims().map(claim => claim.by), ['smeo'])
})

test('handoff after a crash: the dead process keeps the target and its reservation until the lease runs out, then the other takes all of it', async () => {
  const world = setup()
  const target = addTarget(world.plan, 'bread')
  const files = { role: 'batch', planFile: world.planFile, bookFile: world.bookFile, target, item: 'bread', chest: CHEST, count: 20 }

  const crashed = await runWorker({ ...files, by: 'ozo', now: NOW, want: 8 })
  assert.ok(crashed.claim.ok)
  assert.strictEqual(crashed.holds[0].count, 8, 'ozo reserved 8 and exited without releasing anything')

  const early = await runWorker({ ...files, by: 'smeo', now: NOW + MINUTE, want: 20 })
  assert.strictEqual(early.claim.ok, false)
  assert.strictEqual(early.claim.holder, 'ozo', 'within the lease the crashed process still holds the target')
  assert.strictEqual(early.holds.reduce((sum, hold) => sum + hold.count, 0), 12, 'and its 8 stay reserved')

  const late = await runWorker({ ...files, by: 'smeo', now: NOW + 12 * MINUTE, want: 20 })
  assert.ok(late.claim.ok, 'after the lease ran out smeo takes the target')
  assert.strictEqual(late.holds.reduce((sum, hold) => sum + hold.count, 0), 20, 'and every bread is free again')
  world.clock.at = NOW + 12 * MINUTE
  assert.deepStrictEqual(world.plan.claims().map(claim => claim.by), ['smeo'])
  assert.ok(world.plan.snapshot().claims.some(claim => claim.by === 'ozo' && claim.state === 'expired'), 'the crashed claim is recorded as expired')
})
