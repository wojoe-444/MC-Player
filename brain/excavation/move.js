// Abortable movement for the excavation. Every walk first makes the hand safe (Walter's rule: never move holding lava).
// Every walk is a PLAIN walk (escalate: false): the navigator's production default escalates a go-to the plain planner cannot solve (it digs,
// bridges and pillars, brain/nav/reach.js), which dug through a player's wall to reach a section and pillared up to a drop still in the air
// (real-physics lab, test/excavation-build.physics.test.js E1/E2). The job digs only room blocks it has checked (plan.checkCell) and places only
// its own recorded pillar; a place it cannot walk to is reported, never forced.
const { gotoNear } = require('../util')
const PLAIN_WALK = { escalate: false }

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

module.exports = function makeMover({ bot, goals, tryGoto, safehand, stopNav = () => {} }) {
  const halt = () => { try { stopNav() } catch {} }

  // Walk onto an exact goal. Throws AbortError when the scheduler stops the task. Resolves {ok, err}.
  async function goto(ctx, goal, label, ms = 30000) {
    ctx && ctx.checkpoint()
    await safehand.ensureSafeForMove()
    const work = Promise.resolve(tryGoto(goal, label, ms, PLAIN_WALK))
    let res
    if (ctx) {
      let dispose
      const aborted = new Promise((_, rej) => { dispose = ctx.onAbort(rej) })
      try { res = await Promise.race([work, aborted]) }
      catch (e) { halt(); await Promise.race([work.catch(() => {}), sleep(2000)]); throw e }
      finally { dispose() }
      ctx.checkpoint()
    } else res = await work
    return res || { ok: false, err: 'no result' }
  }

  // Walk next to a block (chests). true when within reach afterwards.
  async function near(ctx, pos, radius, label, ms = 60000) {
    await safehand.ensureSafeForMove()
    return gotoNear({ bot, goals, tryGoto, ctx, pos, radius, label, ms, stop: stopNav, escalate: PLAIN_WALK.escalate })
  }

  return { goto, near, halt }
}
