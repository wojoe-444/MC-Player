#!/usr/bin/env node
// Read-only field diagnostics for a retained solo project trial folder (#456). Prints JSON; writes nothing.
//   node tools/offline/project-field.js ~/.mc-player-offline/runs/project-<uuid> [...]
// New runs already carry the fuller version in result.json under project.field. A retained folder has lost
// the world, checkpoint, journal and safety log, so those parts come back as gaps or ledger-only answers.
'use strict'
const F = require('./lib/project-field')
const dirs = process.argv.slice(2)
if (!dirs.length) { console.error('usage: node tools/offline/project-field.js RUN_DIR [...]'); process.exit(2) }
let failed = 0
for (const dir of dirs) {
  try { console.log(JSON.stringify({ run: require('path').basename(dir), field: F.fromRetained(dir) }, null, 1)) } catch (e) { failed++; console.error(require('path').basename(dir) + ': ' + e.message) }
}
process.exit(failed ? 1 : 0)
