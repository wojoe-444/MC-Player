'use strict'
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const WorldSync = require('prismarine-world/src/worldsync')

module.exports = function field(canopy = false, x = 0, y = 65) {
  const map = new Map()
  const set = (p, name, age) => map.set(p.toString(), { name, age })
  const crop = i => new Vec3(x + i, y, 4)
  const water = new Vec3(x + 3, y - 1, 3)
  set(water, 'water')
  for (let i = 0; i < 3; i++) {
    set(crop(i).offset(0, -1, 0), 'dirt')
    if (canopy) for (let dy = 0; dy <= 2; dy++) set(crop(i).offset(0, dy, 1), 'stone')
  }
  const f = {
    water, crop, set, map, walks: [], trade: {}, farm: { batches: 2, canopy },
    bag: who => ({ wheat: 0, bread: 0, cooked_beef: 64, ...(who === 'ozo'
      ? { barrel: 1, stone_hoe: 1, wheat_seeds: 5, glass: canopy ? 6 : 0 }
      : { crafting_table: 1 }) }),
    advanceGrowth() {
      for (let i = 0; i < 3; i++) {
        const plant = map.get(crop(i).toString())
        assert.equal(plant.name, 'wheat')
        plant.age = Math.min(7, plant.age + 1)
      }
    },
    attach(bot, bag, event) {
      bot.entity.position = new Vec3(-9, 65, -2)
      bot.entity.onGround = true
      bot.inventory.emptySlotCount = () => 12
      const station = bot.blockAt, place = bot.placeBlock
      bot.blockAt = p => {
        if (p.z === 0 && p.y <= y) return station(p)
        const b = map.get(p.toString())
        return { name: b?.name || 'air', position: p, getProperties: () => ({ age: b?.age, level: 0 }) }
      }
      // Real Prismarine voxel traversal over the synthetic terrain, including
      // the bank, glass and the lower collision surface of farmland.
      bot.world = new WorldSync()
      bot.world.getBlock = p => {
        const b = bot.blockAt(p)
        if (p.y === y - 1 && b.name === 'air') b.name = 'stone'
        b.shapes = ['air', 'water', 'wheat'].includes(b.name) ? [] : [[0, 0, 0, 1, b.name === 'farmland' ? .9375 : 1, 1]]
        if (f.hidden?.equals(p)) return null
        return b
      }
      bot.canSeeBlock = b => {
        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
        const dir = b.position.offset(.5, .5, .5).minus(eye)
        const hit = bot.world.raycast(eye, dir.normalize(), eye.distanceTo(b.position),
          (block, iter) => block.position.equals(b.position) || !!iter.intersect(block.shapes, block.position))
        return hit?.position.equals(b.position)
      }
      bot.pathfinder = {
        movements: { canDig: false, canOpenDoors: false, allow1by1towers: false, allowParkour: false, scafoldingBlocks: [] },
        setGoal(g) {
          this.goal = g
          if (g) f.walks.push([bot.username, g.x, g.y, g.z])
        }
      }
      bot.waitForTicks = async n => {
        const g = bot.pathfinder.goal
        if (g) {
          if (!f.stuck) bot.entity.position = new Vec3(g.x + (f.stopX ?? .5), g.y, g.z + (f.stopZ ?? .5))
          bot.pathfinder.goal = null
          f.onWalk?.(bot)
        }
        if (bot.forward) bot.entity.position = bot.entity.position.offset(0, 0, .2 * n)
        if (bot.drop && bot.entity.position.distanceTo(bot.drop) < .65 && !f.noPickup) {
          bag.wheat++
          bag.wheat_seeds += 2
          bot.drop = null
          event('pickup')
        }
      }
      bot.lookAt = async () => {}
      bot.setControlState = (key, value) => { assert.equal(key, 'forward'); bot.forward = value }
      bot.activateBlock = async b => {
        assert.equal(bot.heldItem.name, 'stone_hoe')
        assert.equal(b.name, 'dirt')
        if (!f.noTill) set(b.position, 'farmland')
        event('till')
      }
      bot.placeBlock = async (b, face) => {
        const p = b.position.plus(face)
        if (p.z === 0) return place(b, face)
        const item = bot.heldItem.name
        assert.equal(bot.blockAt(p).name, 'air')
        if (item === 'wheat_seeds') {
          assert.equal(b.name, 'farmland')
          set(p, 'wheat', 0)
        } else {
          assert.equal(item, 'glass')
          set(p, 'glass')
        }
        if (!f.noCost) bag[item]--
        event(item)
      }
      bot.dig = async b => {
        assert.equal(b.name, 'wheat')
        assert.equal(b.getProperties().age, 7)
        set(b.position, 'air')
        bot.drop = b.position.offset(.5, 0, .5)
        event('cut')
      }
    }
  }
  return f
}
