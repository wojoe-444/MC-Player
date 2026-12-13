'use strict'

// Only baseline() requests this mode. Keep ordinary manifests and both caches independent.
const suffix = '-iron-canaries-v1'
function version(base, diagnostic) {
  return diagnostic ? base + suffix : base
}

function request({ hostCanary, fsCanary, set, list, allowAcceptance }) {
  if (!hostCanary && !fsCanary) return null
  if (hostCanary !== true || fsCanary !== true || set !== 'dev' || allowAcceptance ||
      list.length !== 1 || list[0].name !== 'iron-shaft-round-trip') {
    throw Error('baseline canaries require --host-canary --fs-canary together on iron-shaft-round-trip --set dev only')
  }
  return { baselineCanaries: true, hostCanary, fsCanary }
}

function eligible(o) {
  if (o.baselineCanaries !== true || o.hostCanary !== true || o.fsCanary !== true ||
      o.campaign || o.bots || o.field || o.woodProbe || o.sc?.projectTrial ||
      o.ignoreWorld !== false || o.worldUp != null || o.guardEveryMs != null || o.ports != null) return false
  const m = o.manifest
  return o.sc === require('../scenarios').scenarios.find(s => s.name === 'iron-shaft-round-trip') &&
    require('../worlds').DEV.includes(o.world) && m?.world?.set === 'dev' && m.world.id === o.world.id &&
    m.world.seed === o.world.seed && m.conditions?.scenario === o.sc.name && !m.campaign && !m.conditions.campaign &&
    m.fresh === true && m.code?.dirty === false && m.code.commit === o.commit && /^[a-f0-9]{40}$/.test(o.commit) &&
    typeof m.bedVersion === 'string' && m.bedVersion.endsWith(suffix)
}

module.exports = { request, eligible, version }
