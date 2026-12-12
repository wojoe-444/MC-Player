// Read-only exclusion for safety torches. Safety can scan before the pilot
// exists, including on a rejoin under a half-built canopy. Never load a second
// project runtime (it can rename checkpoints, replan and write state).
'use strict'
const fs = require('node:fs')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function protectedCells(api) {
  const bot = api.bot
  if (process.env.AUTOPILOT_PROJECT_EXECUTE !== 'on' || bot.game?.dimension !== 'overworld') return null
  const read = name => JSON.parse(fs.readFileSync(api.statePath(name + '.json'), 'utf8').replace(/^\uFEFF/, ''))
  const has = name => fs.existsSync(api.statePath(name))
  try {
    const mode = (process.env.AUTOPILOT_PROJECTS || '').toLowerCase()
    if (['0', 'off', 'false'].includes(mode) || has('projects-off') ||
        (!['1', 'on', 'true'].includes(mode) && !has('projects-on'))) return null
    const permit = read('project-solo')
    const { site, project } = permit
    if (permit.status !== 'granted' || permit.dimension !== 'overworld' || typeof project !== 'string' ||
        !Array.isArray(site) || site.length !== 3 || !site.every(Number.isSafeInteger)) return null
    const I = require('../memory/world/identity')
    const explicit = typeof api.worldId === 'function' ? api.worldId() : api.worldId
    const world = I.resolveWorld({ explicit, worldDir: api.worldDir })?.id
    const player = I.resolvePlayer({ profileName: api.profile?.get()?.name, bot })
    if (!world || !player || permit.world !== world || permit.player !== player) return null

    const P = require('../autopilot/project')
    const checkpoint = read('autopilot-projects')
    if (checkpoint.v !== P.SCHEMA || checkpoint.world !== world || checkpoint.player !== player) return null
    const raw = checkpoint.graph?.projects?.[project]
    if (raw?.status !== 'active' || !Array.isArray(raw.agents) || raw.agents.length ||
        (raw.owner && raw.owner !== player)) return null
    const { graph } = P.normalizeGraph(checkpoint.graph)
    const p = graph.projects[project], root = p?.root
    if (!['mining-base', 'observatory'].includes(root)) return null
    const [x, y, z] = site, mine = root === 'mining-base'
    if (mine && !same(permit.storage, [x + 1, y, z + 2])) return null

    // Match soloStep's physical template and approvals, including explicit
    // denial overriding a scoped checkpoint grant. Never infer a grant from
    // a permit, a task name, or the presence of a structure.
    const template = require('../autopilot/projecttemplates').make(root, { physical: true, site })
    const approvals = has('project-approvals.json') ? read('project-approvals') : {}
    for (const spec of template.nodes) {
      const node = graph.nodes[spec.id], expected = P.normNode(spec).node
      if (!node || graph.claims[spec.id]) return null
      for (const key of ['kind', 'site', 'approval', 'consumes', 'needs', 'done', 'facility', 'via']) {
        if (!same(node[key], expected[key])) return null
      }
      if (!node.approval) continue
      const key = node.approval.key, grant = approvals[key], scope = P.scopeOf(expected)
      if (P.scopeOf(node) !== scope || grant === 'denied' || grant?.status === 'denied') return null
      if (p.approved[key]?.scope !== scope && !(grant?.status === 'granted' && grant.scope === scope)) return null
    }

    // Both v1 shells require air in *every* gap, including roof corners,
    // door and working space. Only the viewing column extends above them.
    return pos => {
      const dx = pos.x - x, dy = pos.y - y, dz = pos.z - z
      if (!mine && dx === 2 && dz === 2 && dy > 2) return true
      return dx >= 0 && dx < (mine ? 4 : 5) && dz >= 0 && dz < (mine ? 4 : 6) && dy >= 0 && dy <= 2
    }
  } catch { return null } // Missing or invalid state cannot reserve space.
}

module.exports = { protectedCells }
