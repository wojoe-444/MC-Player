// Optional preload for a bot run (NODE_OPTIONS=--require this file, next to tools/bench/offline-preload.js): replaces Math.random with a seeded generator, so the bot's
// own dice start the same on both sides of a comparison. It narrows the noise; it does not make the run deterministic (timing, the server's own mobs and the order of
// events still differ). Off unless the bed is started with --bot-random-seed N, and the manifest says which it was. Env: OFFLINE_BOT_RANDOM_SEED.
'use strict'
function mulberry(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const seed = Number(process.env.OFFLINE_BOT_RANDOM_SEED)
if (Number.isFinite(seed) && process.env.OFFLINE_BOT_RANDOM_SEED !== '') Math.random = mulberry(seed)
module.exports = { mulberry }
