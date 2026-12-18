// Work order step-wood: the wood step stalls in autopilot. A half-felled tree whose lowest hanging log stands seven blocks above the bot (the ground
// pass cannot reach it, and the bag has no block to climb with) was handed to the treefarm finisher once for EVERY visible log of that column.
// S.chopTree (brain/autopilot/skills.js) has a column check that stops this after one failed scaffold search (highColumn), but its threshold
// is one block higher than the ground pass's reach: a base at exactly seven above the bot counts as "in reach" and was searched again and again
// (five finisher runs for five logs). A base eight above was already checked once (chop-remnant-dispatch.test.js). This drives the real
// S.chopTree with the real treefarm finisher on a made-up bot.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { rig, fakeCtx, blockName } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')

function setup(logsY) {
  const r = rig({ pos: [0.5, 64, 0.5], inv: { iron_axe: 1 }, storage: false })     // no dirt, cobblestone or chest: nothing to climb with
  const { bot, engine } = r
  bot.clickWindow = async () => {}
  const reports = []
  const api = { statePath: f => path.join(r.dir, f), log() {}, say() {}, treefarm: { engine } }
  const S = makeSkills({ bot, api, log(tag, msg) { if (tag === 'CHOP') reports.push(msg) } })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.ctx = fakeCtx()
  S.pickup = async () => bot.pickup()
  S.goto = async () => ({ ok: false, err: 'no path' })
  for (const y of logsY) bot.setBlock(4, y, 0, 'oak_log')
  return { ...r, S, bot, reports }
}

test('a half-felled column whose lowest log is seven above the bot gets one failed scaffold search, not one per visible log', async t => {
  const { S, bot, reports, stop } = setup([71, 72, 73, 74, 75])
  t.after(stop)
  assert.equal(await S.chopTree(4, { escalate: false, ms: 10000 }), 0)
  const searches = reports.filter(m => /finishing: /.test(m))
  assert.equal(searches.length, 1, 'the finisher was asked about the same column ' + searches.length + ' times: ' + JSON.stringify(reports))
  assert.equal(bot.count('oak_log'), 0, 'no log is cut: there is nothing to climb with')
  for (const y of [71, 72, 73, 74, 75]) assert.equal(blockName(bot, 4, y, 0), 'oak_log')
})
