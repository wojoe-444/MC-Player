// brain/contracts: the typed records between perception, decision, skill and outcome (issue #441). A plain library, not a module: no bot, no clock, no files.
// Hot reload note: a module reload clears only its own folder from require.cache, so this library stays loaded until the bot restarts. That is safe because every record
// carries its version and readers skip what they do not know; a changed contract goes live at the next restart (brain/INTERFACE.md section 15).
'use strict'
const S = require('./schema')
const ids = require('./ids')
const sanitize = require('./sanitize')
const V = require('./validate')
const adapters = require('./adapters')

module.exports = {
  VERSION: S.VERSION, KINDS: S.KINDS, ENUMS: S.ENUMS, ENVELOPE: S.ENVELOPE, MIGRATIONS: S.MIGRATIONS,
  validate: V.validate, read: V.read, upgrade: V.upgrade,
  scrub: sanitize.scrub, clean: sanitize.clean, redact: sanitize.redact,
  makeCid: ids.makeCid, CID_RE: ids.CID_RE, iso: ids.iso,
  adapters,
  get reconstruct() { return require('./replay').reconstruct }, get render() { return require('./replay').render }
}
