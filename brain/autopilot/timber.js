'use strict'
// Minecraft 1.21.6 also uses _stem for crops, mushrooms and big dripleaf.
const LOG_RE = /^(?:stripped_)?(?:(?:oak|dark_oak|pale_oak|spruce|birch|jungle|acacia|cherry|mangrove)_(?:log|wood)|(?:crimson|warped)_(?:stem|hyphae))$/

// The wood a furnace turns into charcoal and burns as fuel (vanilla tag logs_that_burn): every overworld species, all four forms.
// LOG_RE above also matches the nether stems and hyphae, which neither smelt nor burn. Torch-making on Walter's Earth map
// (trees are oak_wood, stripped_spruce_wood ...) picked a wood block for charcoal that SMELT_OF did not list, and the smelt
// contract refused it as bad-args (live LAN 62616, 02:53). SMELT_OF, FUEL, the torch step and brain/charcoal all read this one list.
const WOOD_SPECIES = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
const CHARCOAL_LOGS = ['%_log', '%_wood', 'stripped_%_log', 'stripped_%_wood'].flatMap(f => WOOD_SPECIES.map(s => f.replace('%', s)))
const CHARCOAL_LOG_SET = new Set(CHARCOAL_LOGS)
const burnsToCharcoal = (name) => CHARCOAL_LOG_SET.has(name)

module.exports = { LOG_RE, WOOD_SPECIES, CHARCOAL_LOGS, burnsToCharcoal }
