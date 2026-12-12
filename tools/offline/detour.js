'use strict'
// Explicit development-only entry point. No bypass for the reset gate.
if (require.main === module) {
  require('./lib/experience-route').smoke({ modules: process.env.NODE_PATH, detour: true })
    .then(r => console.log(r.skipped || r.probes[0].complete + ' pair(s), inspect reuse in retained result'))
    .catch(e => { console.error(e); process.exitCode = 1 })
}
