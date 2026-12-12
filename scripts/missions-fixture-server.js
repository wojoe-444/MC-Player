// Serve the real dashboard on localhost over two SYNTHETIC agents (test/dashboard.missions.fixtures.js), to look at the Missions page on a phone-sized and a desktop-sized window.
//   node scripts/missions-fixture-server.js [port]      default 8791; fixtures go to a fresh temp folder, which is removed on exit
// It reads no live bot data: BOT_OZO_DIR and BOT_SMEO_DIR point at the temp folder. It is the same read-only dashboard server; nothing here starts a game server or contacts one.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { writeFixtures } = require('../test/dashboard.missions.fixtures')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'missions-fixture-'))
const fx = writeFixtures(root, Date.now())
process.env.BOT_OZO_DIR = fx.ozo
process.env.BOT_SMEO_DIR = fx.smeo
process.env.PORT = process.argv[2] || process.env.PORT || '8791'
// keep the live fixture agent (ozo) looking live for as long as this runs; smeo stays silent
const beat = path.join(fx.ozo, 'brain', 'state', 'views', 'latest.json'), ck = path.join(fx.ozo, 'brain', 'state', 'autopilot-missions.json')
setInterval(() => { try { const b = JSON.parse(fs.readFileSync(beat, 'utf8')); b.at = new Date().toISOString(); fs.writeFileSync(beat, JSON.stringify(b)); const c = JSON.parse(fs.readFileSync(ck, 'utf8')); c.savedAt = Date.now() - 25e3; fs.writeFileSync(ck, JSON.stringify(c)) } catch {} }, 10000).unref()
const cleanup = () => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} }
process.on('exit', cleanup)
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
console.log(`fixture folder ${root}`)
require('../dashboard/server.js')
