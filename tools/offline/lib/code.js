// The code the offline bed runs: a commit (from `git archive`, cached per sha) or a folder as it is on disk (the fixer's working copy, change not yet committed).
// And one bot folder per run, built the way tools/bench/bench.js builds it: the code, the ozo profile and seed files minus what belongs to the live world, a work
// zone round the arena, node_modules borrowed through a link. Nothing secret goes in: no *.key files, no bot.local.env, no auth-cache, no lan-port.txt.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')

const SKIP_TOP = ['app', 'design', 'docs', 'legacy', 'plugin-eval', 'arena', 'eval', 'playbooks', 'node_modules', '.git', '.bench', '.trial-server', '.github', 'dashboard/web', 'vendor/node_modules', '.fixer-scratch']
const SECRET = /(\.key|\.local\.env|lan-port\.txt)$|[\\/](auth-cache|brain[\\/]state)([\\/]|$)/
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).toString().trim()

// Take a borrowed-folder link off before deleting what is around it: a recursive delete or `git worktree remove` can follow a junction and empty the real folder
// (tools/deployer.js deleted 20 packages out of the live bots' node_modules that way on 2026-11-11). -> true when no link is left.
function dropLink(p) {
  try { if (!fs.lstatSync(p).isSymbolicLink()) return true } catch { return true }
  try { fs.unlinkSync(p) } catch { try { fs.rmdirSync(p) } catch { /* checked below */ } }
  try { fs.lstatSync(p); return false } catch { return true }
}
const LINKS = ['node_modules', path.join('vendor', 'node_modules')]
// delete a bot or code folder, links first; refuses (and leaves it) when a link will not come off
function removeTree(dir) {
  if (!fs.existsSync(dir)) return true
  for (const l of LINKS) if (!dropLink(path.join(dir, l))) return false
  fs.rmSync(dir, { recursive: true, force: true })
  return true
}

function resolveCommit(repo, ref) { return git(repo, 'rev-parse', '--verify', ref + '^{commit}') }

// a commit's code at <bedDir>/code/<sha>, from git archive (only tracked files, so no secrets), extracted with tar
function fromCommit(bedDir, repo, ref) {
  const sha = resolveCommit(repo, ref), dir = path.join(bedDir, 'code', sha)
  if (fs.existsSync(path.join(dir, 'join.js'))) return { dir, sha }
  fs.mkdirSync(dir, { recursive: true })
  const tar = path.join(bedDir, 'code', sha + '.tar')
  const excludes = SKIP_TOP.map(s => `:(exclude)${s}`)
  git(repo, 'archive', '--format=tar', '-o', tar, sha, '--', '.', ...excludes)
  // relative path, run inside the folder: GNU tar (Git for Windows puts it first on PATH) reads "C:\..." as a remote host; Windows' bsdtar takes either
  const r = spawnSync('tar', ['-xf', path.relative(dir, tar).split(path.sep).join('/')], { cwd: dir, encoding: 'utf8', timeout: 120000, windowsHide: true })
  try { fs.unlinkSync(tar) } catch { /* ignore */ }
  if (r.status !== 0) { removeTree(dir); throw new Error('tar failed: ' + (r.stderr || r.error || '').toString().slice(0, 200)) }
  return { dir, sha }
}

const skipRel = (rel) => SKIP_TOP.some(s => rel === s || rel.startsWith(s + '/')) || SECRET.test('/' + rel)
function copyCode(src, dest, omitJudge = false) {
  fs.mkdirSync(dest, { recursive: true })
  fs.cpSync(src, dest, { recursive: true, filter: (s) => { const rel = path.relative(src, s).split(path.sep).join('/'); return rel === '' || (!skipRel(rel) && !(omitJudge && ['tools/offline','test'].includes(rel))) } })
}

// the folder a run plays from. modules: the node_modules to borrow (the bed's own repo's); vendorModules likewise for vendor/node_modules (605 MB: never copied).
function prepareBot(botDir, { codeDir, commit = null, modules, vendorModules, bot = 'ozo', zone = { x: 0, z: 0, r: 46 }, omitJudge = false }) {
  if (!removeTree(botDir)) throw new Error('could not take the node_modules link off an old bot folder: ' + botDir)
  copyCode(codeDir, botDir, omitJudge)
  fs.mkdirSync(path.join(botDir, 'brain', 'state'), { recursive: true })
  fs.symlinkSync(modules, path.join(botDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  if (vendorModules && fs.existsSync(vendorModules)) { fs.mkdirSync(path.join(botDir, 'vendor'), { recursive: true }); fs.symlinkSync(vendorModules, path.join(botDir, 'vendor', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') }
  const cfg = path.join(codeDir, 'bots', bot)
  if (fs.existsSync(path.join(cfg, 'profile.json'))) fs.copyFileSync(path.join(cfg, 'profile.json'), path.join(botDir, 'brain', 'state', 'profile.json'))
  // the bot's seed files, except what belongs to the live world: its work zone (centred on the live base) and its death memory (live coordinates)
  const seed = path.join(cfg, 'seed')
  if (fs.existsSync(seed)) fs.cpSync(seed, botDir, { recursive: true, filter: (s) => !/[\\/](zone|safety-tuning)\.json$/.test(s) })
  fs.writeFileSync(path.join(botDir, 'brain', 'state', 'zone.json'), JSON.stringify({ _note: 'offline bed arena', workZone: zone, noDig: [] }))
  // brain/runlog reads the commit from .git/HEAD when git cannot: tag the run's days with the code it ran
  if (commit) { fs.mkdirSync(path.join(botDir, '.git'), { recursive: true }); fs.writeFileSync(path.join(botDir, '.git', 'HEAD'), commit + '\n') }
  return botDir
}

// the bot's dependencies differ from the borrowed node_modules: the run still goes, and the result says so
function depsDiffer(codeDir, modulesRepo) {
  const deps = (d) => { try { const j = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')); return JSON.stringify(j.dependencies || {}) } catch { return null } }
  return deps(codeDir) !== deps(modulesRepo)
}

module.exports = { dropLink, removeTree, resolveCommit, fromCommit, copyCode, prepareBot, depsDiffer, SKIP_TOP, skipRel }
