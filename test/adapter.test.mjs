import test from 'node:test'
import assert from 'node:assert/strict'
import {OperationQueue} from '../ui/iroh-bridge.js'

test('relay probes are bounded and leave bridge capacity for media and cleanup', async () => {
  const queue = new OperationQueue(2, 3),
    release = []
  let active = 0,
    maximum = 0
  const tasks = Array.from({length: 5}, () =>
    queue.run(async () => {
      active++
      maximum = Math.max(maximum, active)
      await new Promise(resolve => release.push(resolve))
      active--
    })
  )
  await assert.rejects(
    queue.run(() => {}),
    /queue is full/
  )
  while (release.length || queue.waiting.length || queue.active) {
    for (const done of release.splice(0)) done()
    await new Promise(resolve => setImmediate(resolve))
  }
  await Promise.all(tasks)
  assert.equal(maximum, 2)
  await assert.rejects(
    queue.run(() => {
      throw Error('failed')
    }),
    /failed/
  )
  assert.equal(await queue.run(() => 42), 42)
})
