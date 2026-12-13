// A bot process for the two-process coordination tests (issues #739 and #733): opens the shared settlement plan and the warehouse reservation book
// from temporary files, runs one role and prints its answers as one JSON line. Not a test itself. node test/coord-book.worker.js '<json>'
//   { role: claimAll|drain|batch, by, planFile, bookFile, now, start?, ... }
// A batch re-reads and claims once more after a stale refusal, as brain/coord/engine.js does.
'use strict'
const fs = require('fs')
const { openPlan } = require('../brain/coord/plan')
const { openBook } = require('../brain/warehouse/book')

const spec = JSON.parse(process.argv[2])
const clock = { at: spec.now }
const plan = openPlan(spec.planFile, { now: () => clock.at, waitMs: 20000 })
const book = openBook(spec.bookFile, { now: () => clock.at, waitMs: 20000 })

function waitForStart() {
  if (!spec.start) return
  const began = Date.now()
  while (!fs.existsSync(spec.start) && Date.now() - began < 20000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
}

function claimAll() {
  waitForStart()
  return { claims: spec.targets.map(target => ({ target, ...plan.claim({ by: spec.by, target, readSeq: spec.readSeq }) })) }
}

function drain() {
  waitForStart()
  const read = { chest: spec.chest, count: spec.count, seq: spec.readSeq }
  const taken = []
  for (;;) {
    const reserved = book.reserve({ by: spec.by, request: spec.request, item: spec.item, want: 1, reads: [read], keep: spec.keep })
    if (!reserved.holds.length) break
    for (const hold of reserved.holds) taken.push(book.take(hold.id, hold.count))
  }
  return { taken }
}

function batch() {
  const stale = Number.isInteger(spec.staleReadSeq) ? plan.claim({ by: spec.by, target: spec.target, readSeq: spec.staleReadSeq }) : null
  const firstClaim = plan.claim({ by: spec.by, target: spec.target, readSeq: plan.seq() })
  const claim = firstClaim.stale ? plan.claim({ by: spec.by, target: spec.target, readSeq: plan.seq() }) : firstClaim
  const reserved = book.reserve({ by: spec.by, request: spec.target, item: spec.item, want: spec.want, reads: [{ chest: spec.chest, count: spec.count, seq: book.seq() }] })
  const holds = reserved.holds.map(hold => {
    if (!spec.take) return hold
    let current = book.take(hold.id, hold.count)
    const delivered = Math.min(spec.deliver ?? current.taken, current.taken)
    if (delivered > 0) current = book.settle(hold.id, { delivered })
    return current
  })
  let released = []
  if (spec.interrupt) {
    released = plan.release(spec.by, 'interrupted')
    for (const hold of holds.filter(each => each.state === 'carried')) {
      const unused = hold.taken - hold.delivered - hold.returned - hold.lost
      Object.assign(hold, book.settle(hold.id, { returned: unused }))
    }
  }
  return { stale, firstClaim, claim, reserved: { free: reserved.free, stock: reserved.stock }, holds, released }
}

const roles = { claimAll, drain, batch }
console.log(JSON.stringify({ by: spec.by, pid: process.pid, ...roles[spec.role]() }))
