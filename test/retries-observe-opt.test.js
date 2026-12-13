'use strict'
const test = require('node:test')
const { run } = require('../tools/retries-observe-bench')

test('retry observations match full Block rays and respect live guards, overrides and unloading', () => run(true))
