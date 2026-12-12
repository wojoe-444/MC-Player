// brain/autopilot/projecttemplates.js: the projects the graph knows how to start (issue #456). Pure data. A template is a spec for project.addProject: nodes plus a root.
//
// Shared prerequisites are the point. The observatory and the mining base both burn planks, cobblestone and coal, so `planks`, `cobble` and `fuel` are single nodes whose target is the SUM
// of what the live projects above them consume (stock `gte: 'auto'`), and their materials are reserved once, in priority order, so one project cannot spend what the other is holding.
//
//   observatory   a sealed, glass-roofed room that sees the night sky. needs glass (sand + fuel, smelted), planks, cobblestone, and the human's approval to place.
//   mining-base   a base at the mine that ore lands in. needs a storage room (a build of its own), cobblestone, torches (coal), and approval.
//   mob-farm      a dark-platform mob farm, judged by brain/outcome itself (its Peaceful gate, its grace, its bar): the structurally complete but unproductive farm of 2026-11-10.
//
// The numbers (12 glass, 24 eligible hours of grace, 0.1 sightings an hour...) are fixture values, not measurements from a world: nothing here has been run live.
'use strict'

const stock = (item, gte, extra = {}) => ({ kind: 'stock', done: { k: 'stock', item, gte }, ...extra })

const SHARED = {
  planks: () => ({ id: 'planks', title: 'oak planks for every project that builds', ...stock('oak_planks', 'auto'), via: 'step', step: 'wood', needs: [] }),
  cobble: () => ({ id: 'cobble', title: 'cobblestone for every project that builds', ...stock('cobblestone', 'auto'), via: 'step', step: 'stone', needs: [] }),
  fuel: () => ({ id: 'fuel', title: 'coal for smelting and torches', ...stock('coal', 'auto'), via: 'pursue', needs: [] }),
}

const TEMPLATES = {
  observatory(o = {}) {
    const site = o.site ? { pos: o.site, label: 'observatory site' } : null
    return {
      id: o.id || 'observatory', title: 'Build an observatory', origin: o.origin || 'self', why: 'a glass-roofed room to watch the night sky from (a long-term ambition, not a survival need)', priority: o.priority == null ? 4 : o.priority,
      approved: o.approved || [], approvedBy: o.approvedBy, root: 'observatory',
      nodes: [
        { id: 'observatory', kind: 'facility', title: 'Observatory', needs: ['glass', 'planks', 'cobble'], done: { k: 'facility', id: 'observatory' }, consumes: { glass: 12, oak_planks: 8, cobblestone: 40 }, via: 'build', site,
          approval: { key: 'build-observatory', why: 'placing about 60 blocks and a glass roof at the site' },
          facility: { label: 'observatory', unit: 'night sky sightings', purpose: 'a sealed room under glass from which the night sky and weather are logged', graceH: 24, perHour: 0.1,
            checks: [{ id: 'glass', key: 'glassCells', gte: 12, why: 'the roof and windows are glass' }, { id: 'sky', key: 'skyOpen', is: true, why: 'nothing opaque stands above the glass' }] } },
        { id: 'glass', kind: 'stock', title: '12 glass', done: { k: 'stock', item: 'glass', gte: 'auto' }, needs: ['sand', 'fuel'], consumes: { sand: 12, coal: 2 }, via: 'smelt' },
        { id: 'sand', kind: 'stock', title: 'sand to smelt', done: { k: 'stock', item: 'sand', gte: 'auto' }, needs: [], via: 'step' },
        SHARED.fuel(), SHARED.planks(), SHARED.cobble(),
      ],
    }
  },
  'mining-base'(o = {}) {
    const site = o.site ? { pos: o.site, label: 'mining base site' } : null
    return {
      id: o.id || 'mining-base', title: 'Build a mining base', origin: o.origin || 'self', why: 'a base at the mine where ore lands in a chest instead of the bag, so trips can be longer', priority: o.priority == null ? 5 : o.priority,
      approved: o.approved || [], approvedBy: o.approvedBy, root: 'mining-base',
      nodes: [
        { id: 'mining-base', kind: 'facility', title: 'Mining base', needs: ['storage-room', 'cobble', 'torches'], done: { k: 'facility', id: 'mining-base' }, consumes: { cobblestone: 20 }, via: 'build', site,
          approval: { key: 'build-mining-base', why: 'placing a walled room at the mine' },
          facility: { label: 'mining base', unit: 'ore items stored', purpose: 'ore delivered into its storage from the mine', graceH: 12, perHour: 8,
            checks: [{ id: 'chest', key: 'storageChests', gte: 1, why: 'ore needs a chest to land in' }] } },
        { id: 'storage-room', kind: 'build', title: 'Storage room', needs: ['planks'], consumes: { oak_planks: 16 }, via: 'build', site,
          done: { k: 'any', of: [{ k: 'roadmap', id: '2.2.storage' }, { k: 'structure', id: 'storage-room' }] },
          approval: { key: 'build-storage-room', why: 'placing chests and a room around them' } },
        { id: 'torches', kind: 'stock', title: '16 torches', done: { k: 'stock', item: 'torch', gte: 16 }, needs: ['fuel'], consumes: { coal: 2 }, via: 'step', step: 'torches' },
        SHARED.fuel(), SHARED.planks(), SHARED.cobble(),
      ],
    }
  },
  'mob-farm'(o = {}) {
    return {
      id: o.id || 'mob-farm', title: 'Build a mob farm', origin: o.origin || 'self', why: 'bones, arrows, string and gunpowder', priority: o.priority == null ? 5 : o.priority,
      approved: o.approved || [], approvedBy: o.approvedBy, root: 'mob-farm',
      nodes: [
        { id: 'mob-farm', kind: 'facility', title: 'Mob farm', needs: ['cobble'], done: { k: 'facility', id: 'mob-farm' }, consumes: { cobblestone: 60 }, via: 'build', site: o.site ? { pos: o.site, label: 'farm site' } : null,
          approval: { key: 'build-mob-farm', why: 'digging a pit and placing a platform' },
          facility: { outcomeKind: 'mobfarm', outcomeBuild: o.outcomeBuild || null } },
        SHARED.cobble(),
      ],
    }
  },
}

function make(name, opt) {
  const spec = TEMPLATES[name]?.(opt || {})
  if (opt?.physical && spec && ['observatory', 'mining-base'].includes(name)) {
    const root = spec.nodes[0]
    for (const n of spec.nodes) if (n.site) n.site.label = name + ' solo v1'
    // A separate approval scope and unit. Daytime observations cannot satisfy the night-sky project.
    root.facility.graceH = 10 / 3600
    root.facility.range = 8
    if (name === 'observatory') {
      root.facility.unit = 'clear sky views'
      root.facility.purpose = spec.why = 'watch the sky through a glass canopy from inside an open-entry shelter'
    } else {
      const storage = spec.nodes[1]
      storage.done = { k: 'structure', id: storage.id }
      root.needs = ['storage-room', 'cobble']
      spec.nodes = spec.nodes.filter(n => !['torches', 'fuel'].includes(n.id))
    }
  }
  return spec || null
}
module.exports = { TEMPLATES, make, names: () => Object.keys(TEMPLATES) }
