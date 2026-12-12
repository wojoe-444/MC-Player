// File-system helpers for the offline campaign store (lib/campaign.js). Everything that touches disk goes through here so the safety rules live in one place:
//   - nothing is ever followed through a symlink or junction (a link inside a tree is a refusal, never a copy, never a recursive delete),
//   - nothing secret is copied (a refusal, not a skip: a checkpoint of a folder with an account token in it must not exist),
//   - nothing is deleted outside the root it was asked to clean, and nothing in Walter's live game folders is read or written.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// An account or credential file anywhere in a tree to be checkpointed. Same families lib/code.js keeps out of a bot folder.
const SECRET = /(^|\/)(auth-cache|\.minecraft_auth|launcher_accounts[^/]*\.json|bot\.local\.env|lan-port\.txt|\.env)(\/|$)|\.(key|pem|token)$/i
// Walter's live places: the game folder and its saves, the live bot checkout. Campaign data must never be read from or written into them.
const LIVE = /(^|\/)(\.minecraft|mc-player-live|minecraft-survival)(\/|$)|(^|\/)saves(\/|$)/i

const posix = (p) => String(p).split(path.sep).join('/')
const isLivePath = (p) => LIVE.test(posix(path.resolve(p))) || LIVE.test(posix(path.resolve(p)) + '/')
// strictly inside (a path is not inside itself)
function isInside(parent, child) { const rel = path.relative(path.resolve(parent), path.resolve(child)); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) }

function sleepMs(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* no sleep, retry at once */ } }

// Windows holds directories open for a moment (virus scanners, indexers); a rename that fails with EPERM/EBUSY/EACCES is tried again.
function renameRetry(a, b, tries = 5) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(a, b) } catch (e) { if (i >= tries - 1 || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) throw e; sleepMs(40 * (i + 1)) }
  }
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, JSON.stringify(obj, null, 1)); try { fs.fsyncSync(fd) } catch { /* best effort */ } } finally { fs.closeSync(fd) }
  renameRetry(tmp, file)
}
function readJson(file, d = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return d } }

function hashFile(file) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(1 << 20)
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)) } finally { fs.closeSync(fd) }
  return h.digest('hex')
}

// Lists a tree without following anything. -> { files: [{ rel, size, mtimeMs }], dirs: [rel], problems: [{ rel, code }] }
// problems: symlink (links and junctions), special (sockets, devices), secret. `exclude`: regexes on the posix relative path; an excluded entry is not looked at.
function walk(root, { exclude = [] } = {}) {
  const out = { files: [], dirs: [], problems: [] }
  const rec = (abs, rel) => {
    let names; try { names = fs.readdirSync(abs).sort() } catch (e) { out.problems.push({ rel: rel || '.', code: 'unreadable' }); return }
    for (const n of names) {
      const r = rel ? `${rel}/${n}` : n, a = path.join(abs, n)
      if (exclude.some(re => re.test(r))) continue
      let st; try { st = fs.lstatSync(a) } catch { out.problems.push({ rel: r, code: 'unreadable' }); continue }
      if (st.isSymbolicLink()) { out.problems.push({ rel: r, code: 'symlink' }); continue }
      if (SECRET.test(r)) { out.problems.push({ rel: r, code: 'secret' }); continue }
      if (st.isDirectory()) { out.dirs.push(r); rec(a, r) } else if (st.isFile()) out.files.push({ rel: r, size: st.size, mtimeMs: st.mtimeMs })
      else out.problems.push({ rel: r, code: 'special' })
    }
  }
  rec(root, '')
  return out
}
const totalBytes = (w) => w.files.reduce((s, f) => s + f.size, 0)
// the on-disk size of a folder, links not followed (used for budgets: it counts leftovers too)
function dirBytes(root) { const w = walk(root); return totalBytes(w) }

// Same tree, same sizes and mtimes? (a world still being written changes under the copy)
function sameSnapshot(a, b) {
  if (a.files.length !== b.files.length) return false
  return a.files.every((f, i) => f.rel === b.files[i].rel && f.size === b.files[i].size && f.mtimeMs === b.files[i].mtimeMs)
}

class Stop extends Error { constructor(reason) { super(reason); this.stop = reason } }

// Copies the listed files of `src` into `dst` and returns { rel: { size, sha256 } } hashed from the COPY. `stop()` is asked between files (return a reason to abort).
function copyFiles(src, dst, walked, { stop } = {}) {
  fs.mkdirSync(dst, { recursive: true })
  for (const d of walked.dirs) fs.mkdirSync(path.join(dst, d), { recursive: true })
  const table = {}
  for (const f of walked.files) {
    const why = stop && stop(); if (why) throw new Stop(why)
    const to = path.join(dst, f.rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(src, f.rel), to)
    table[f.rel] = { size: fs.statSync(to).size, sha256: hashFile(to) }
  }
  return table
}

// Removes every symlink/junction inside a tree (the links themselves, never what they point at) so a recursive delete cannot wander out.
function dropLinks(dir) {
  let names; try { names = fs.readdirSync(dir) } catch { return }
  for (const n of names) {
    const p = path.join(dir, n); let st; try { st = fs.lstatSync(p) } catch { continue }
    if (st.isSymbolicLink()) { try { fs.unlinkSync(p) } catch { try { fs.rmdirSync(p) } catch { /* left; rm below will fail loudly */ } } } else if (st.isDirectory()) dropLinks(p)
  }
}
// Deletes `target` only when it is strictly inside `root`. -> true when gone (or never there).
function removeInside(root, target) {
  if (!isInside(root, target)) throw new Error(`refusing to delete ${target}: not inside ${root}`)
  let st; try { st = fs.lstatSync(target) } catch { return true }
  if (st.isSymbolicLink()) { try { fs.unlinkSync(target) } catch { fs.rmdirSync(target) } return true }
  if (st.isDirectory()) dropLinks(target)
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 60 })
  return !fs.existsSync(target)
}

const isEmptyDir = (d) => { try { return fs.statSync(d).isDirectory() && fs.readdirSync(d).length === 0 } catch { return false } }

module.exports = { SECRET, LIVE, posix, isLivePath, isInside, renameRetry, atomicWriteJson, readJson, hashFile, walk, totalBytes, dirBytes, sameSnapshot, copyFiles, removeInside, dropLinks, isEmptyDir, sleepMs, Stop }
