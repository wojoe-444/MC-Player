'use strict'
const { Worker, workerData, parentPort } = require('node:worker_threads')

// Keep the exact synchronous process query and classifier off the RCON loop.
if (workerData?.experienceGuard === __filename) {
  parentPort.postMessage(require(workerData.guard).worldUp({ bedDir: workerData.bedDir }))
}

function scan({ bedDir }, guard = require.resolve('./guard')) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { experienceGuard: __filename, guard, bedDir } })
    let result
    worker.once('message', value => { result = value })
    worker.once('error', reject)
    worker.once('exit', code => {
      if (code || typeof result?.up !== 'boolean') reject(new Error('process guard failed'))
      else resolve(result)
    })
  })
}

module.exports = { scan }
