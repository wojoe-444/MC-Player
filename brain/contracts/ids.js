// brain/contracts/ids: correlation ids. One cid names one chain (observation -> decision -> outcome); an episode id (ep) names a longer piece of work (an expedition).
'use strict'
const CID_RE = /^[A-Za-z0-9._:-]{3,48}$/
// time in base 36 makes ids from different runs differ even when the per-process sequence starts again; the sequence keeps ids apart inside one run
const makeCid = (t, seq, prefix = 'c') => `${prefix}-${Math.floor(t).toString(36)}-${Math.floor(seq).toString(36)}`
const iso = (t) => { const d = new Date(t); return Number.isFinite(d.getTime()) ? d.toISOString() : null }
module.exports = { CID_RE, makeCid, iso }
