// Java and the server jar for the offline bed. Nothing is installed: Java is the runtime the Minecraft launcher already ships (or one on PATH), and the jar is the
// official Mojang server for 1.21.6, downloaded once from Mojang's own version manifest and checked against the sha1 Mojang publishes.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const https = require('https')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const VERSION = '1.21.6'
const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'

// the Java the Minecraft launcher (Microsoft Store edition, then the classic one) keeps for the game: java-runtime-delta is Java 21, which 1.21.6 needs
function launcherRuntimes(home = os.homedir(), localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')) {
  const roots = [path.join(localAppData, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime'), path.join(home, 'AppData', 'Roaming', '.minecraft', 'runtime'), path.join(localAppData, 'Programs', 'Minecraft', 'runtime')]
  const exe = process.platform === 'win32' ? 'javaw.exe' : 'java'
  const out = []
  for (const r of roots) for (const name of ['java-runtime-delta', 'java-runtime-epsilon']) {
    const p = path.join(r, name, process.platform === 'win32' ? 'windows-x64' : '', name, 'bin', exe)
    out.push(p)
  }
  return out
}

function javaMajor(exe) {
  const java = exe.replace(/javaw(\.exe)?$/i, (m) => m.replace(/w/i, ''))     // javaw prints nothing; ask java.exe beside it
  const r = spawnSync(java, ['-version'], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  const m = /version "(\d+)/.exec(`${r.stderr || ''}${r.stdout || ''}`)
  return m ? Number(m[1]) : null
}

// -> path to a java(w) of version 21 or newer, or null. Order: MC_OFFLINE_JAVA, JAVA_HOME, the launcher's runtime, PATH.
function findJava({ env = process.env, exists = fs.existsSync, major = javaMajor } = {}) {
  const exe = process.platform === 'win32' ? 'javaw.exe' : 'java'
  const cands = [env.MC_OFFLINE_JAVA, env.JAVA_HOME && path.join(env.JAVA_HOME, 'bin', exe), ...launcherRuntimes()].filter(Boolean)
  for (const c of cands) if (exists(c) && (major(c) || 0) >= 21) return c
  const w = spawnSync(process.platform === 'win32' ? 'where' : 'which', [exe], { encoding: 'utf8', timeout: 10000, windowsHide: true })
  const onPath = String(w.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean)
  return onPath && (major(onPath) || 0) >= 21 ? onPath : null
}

function get(url) {
  return new Promise((resolve, reject) => https.get(url, { headers: { 'User-Agent': 'mc-offline-bed' } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return resolve(get(res.headers.location))
    if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode + ' for ' + url))
    const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)))
  }).on('error', reject))
}

// the jar at <bedDir>/server.jar, downloaded once (only from Mojang's manifest, sha1-checked). Also accepts a jar that already exists in a sibling trial folder.
async function ensureJar(bedDir, { version = VERSION, log = () => {} } = {}) {
  const jar = path.join(bedDir, 'server.jar')
  if (fs.existsSync(jar)) return jar
  fs.mkdirSync(bedDir, { recursive: true })
  const manifest = JSON.parse(await get(MANIFEST))
  const v = manifest.versions.find(x => x.id === version)
  if (!v) throw new Error('Mojang has no version ' + version)
  const dl = JSON.parse(await get(v.url)).downloads.server
  log(`downloading the ${version} server (${(dl.size / 1e6).toFixed(0)} MB) from Mojang`)
  const buf = await get(dl.url)
  if (crypto.createHash('sha1').update(buf).digest('hex') !== dl.sha1) throw new Error('sha1 mismatch on the downloaded jar, not using it')
  fs.writeFileSync(jar + '.tmp', buf); fs.renameSync(jar + '.tmp', jar)
  return jar
}

module.exports = { VERSION, findJava, javaMajor, launcherRuntimes, ensureJar }
