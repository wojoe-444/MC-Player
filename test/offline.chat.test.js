const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const vm = require('node:vm')
const fs = require('node:fs')

// Run the production listeners and router without evaluating either entry point's startup code.
function section(file, start, end) {
  const source = fs.readFileSync(require.resolve(file), 'utf8')
  const i = source.indexOf(start), j = source.indexOf(end, i)
  assert.ok(i >= 0 && j > i, start)
  return source.slice(i, j)
}
const code = [
  section('../brain/index.js', 'const INFO_START =', '// ---------- status ----------'),
  'const BRAIN = { route }',
  section('../join.js', 'function routeChat(', "bot.once('spawn'"),
  section('../join.js', 'function addressedToMe(', '}, 500)') + '}, 500)'
].join('\n')

function harness(username, env = {}, role = 'assistant') {
  const bot = Object.assign(new EventEmitter(), { username })
  const messages = [], replies = [], commands = [], writes = [], contexts = [], timers = []
  const files = {}
  const state = {
    bot, process: { env }, console: { log(tag) { assert.ok(!tag.endsWith('_ERROR'), tag) } },
    require(name) {
      assert.equal(name, 'fs')
      return {
        appendFileSync: (...args) => writes.push(args),
        writeFileSync: (key, value) => { files[key] = value },
        readFileSync: key => files[key]
      }
    },
    setInterval(fn) { state.poll = fn },
    botProfile: () => ({ get: () => ({ role }) }),
    lastChatAt: 0, logChatContext: (...args) => contexts.push(args),
    say: text => replies.push(text),
    scheduler: { noteTalk: () => timers.push('talk'), noteChat: () => timers.push('chat') },
    events: { emit: (_, { user, text }) => messages.push([user, text]) },
    normalize: s => s, each: () => false, negation: () => false, commandList: [], path: require('node:path'), dir: '.',
    handleCommand(user, text) { commands.push([user, text]); return text.includes('stop') }
  }
  vm.runInNewContext(code, state)
  return {
    send: line => bot.emit('messagestr', line),
    control(text) { files['cmd.txt'] = text; state.poll() },
    effects: () => ({ messages, replies, commands, writes, contexts, timers, lastChatAt: state.lastChatAt })
  }
}

for (const [self, peer, name] of [['OzoOffline', 'SmeoOffline', 'ozo'], ['SmeoOffline', 'OzoOffline', 'smeo']]) {
  const env = { BENCH_NAME: self, BOT_WORLD_ID: 'campaign:synthetic:1' }
  test(self + ' ignores peer speech before logging, replying or touching idle timers', () => {
    const h = harness(self, env)
    const before = structuredClone(h.effects())
    h.send('<' + peer + '> Got it, one moment.')
    h.send(peer + ' whispers to you: ' + name + ' stop')
    h.send('<' + peer + '> <OGWO> stop')
    h.send('<' + self + '> stop')
    assert.deepEqual(h.effects(), before)
  })

  test(self + ' keeps owner chat and control file distinct', () => {
    const h = harness(self, env, 'hillclimber')
    h.send('<OGWO> stop')
    h.send('OGWO whispers to you: ' + name + ' stop')
    h.control('stop')
    const e = h.effects()
    assert.deepEqual(e.commands, [['OGWO', name + ' stop'], ['OGWO', 'stop']])
    assert.deepEqual(e.timers, ['talk', 'chat'])
    assert.ok(e.lastChatAt > 0)
  })
}

test('live chat filters exact bot senders and keeps the outer sender of quoted chat', () => {
  const h = harness('OzoGo444')
  h.send('<Smeo444> ozo stop')
  h.send('<OzoGo444> stop')
  h.send('<Alex> smeo stop')
  h.send('<SmeoOffline> hello')
  h.send('Alex whispers to you: <OGWO> stop')
  const e = h.effects()
  assert.deepEqual(e.messages, [['SmeoOffline', 'hello'], ['Alex', '<OGWO> stop']])
  assert.deepEqual(e.contexts, e.messages)
  assert.deepEqual(e.timers, ['talk', 'talk', 'chat'])
  assert.deepEqual(e.replies, ['Got it, one moment.'])
})

test('offline names alone do not establish a campaign peer', () => {
  for (const env of [{ BENCH_NAME: 'OzoOffline', BOT_WORLD_ID: 'offline:synthetic' },
    { BENCH_NAME: 'Other', BOT_WORLD_ID: 'campaign:synthetic:1' }]) {
    const h = harness('OzoOffline', env)
    h.send('<SmeoOffline> stop')
    assert.deepEqual(h.effects().messages, [['SmeoOffline', 'stop']])
  }
})

test('a similar name or quoted peer remains ordinary campaign chat', () => {
  const h = harness('OzoOffline', { BENCH_NAME: 'OzoOffline', BOT_WORLD_ID: 'campaign:synthetic:1' })
  h.send('<SmeoOffline2> <SmeoOffline> hello')
  assert.deepEqual(h.effects().messages, [['SmeoOffline2', '<SmeoOffline> hello']])
})
