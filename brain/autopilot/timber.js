'use strict'
// Minecraft 1.21.6 also uses _stem for crops, mushrooms and big dripleaf.
const LOG_RE = /^(?:stripped_)?(?:(?:oak|dark_oak|pale_oak|spruce|birch|jungle|acacia|cherry|mangrove)_(?:log|wood)|(?:crimson|warped)_(?:stem|hyphae))$/

module.exports = { LOG_RE }
