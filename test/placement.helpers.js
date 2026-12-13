'use strict'
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')

// Never import join.js (login and other side effects). Evaluate only the
// production wrapper, with the synthetic bot as its sole external binding.
const source = readFileSync(require.resolve('../join.js'), 'utf8')
const wrapper = source.match(/^function forcePlaceLook\(\) \{[^]*?^\}/m)?.[0]
if (!wrapper) throw new Error('Review join.js forcePlaceLook extraction')

function installPlacement(bot, wrapped) {
  bot.supportFeature = name => bot.registry.supportFeature(name)
  require('mineflayer/lib/plugins/generic_place')(bot)
  require('mineflayer/lib/plugins/place_block')(bot)
  if (wrapped) runInNewContext(wrapper + '\nforcePlaceLook()', { bot })
}

module.exports = { installPlacement }
