import test from 'node:test'
import assert from 'node:assert/strict'
import {BackendQueue} from '../broadcaster/backend.mjs'

test('admission bursts stay bounded and cannot starve policy renewal', async () => {
  const queue = new BackendQueue(2, 3),
    releases = [],
    started = []
  const task = name => async () => {
    started.push(name)
    await new Promise(r => releases.push(r))
    return name
  }
  const jobs = [
    queue.run(task('join1')),
    queue.run(task('join2')),
    queue.run(task('join3')),
    queue.run(task('join4')),
    queue.run(task('policy'), true)
  ]
  await assert.rejects(queue.run(task('overflow')), /unavailable/)
  await new Promise(r => setImmediate(r))
  assert.deepEqual(started, ['join1', 'join2'])
  releases.shift()()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(started, ['join1', 'join2', 'policy'])
  while (releases.length || queue.waiting.length || queue.active) {
    for (const release of releases.splice(0)) release()
    await new Promise(r => setImmediate(r))
  }
  assert.deepEqual(await Promise.all(jobs), [
    'join1',
    'join2',
    'join3',
    'join4',
    'policy'
  ])
  queue.close()
  await assert.rejects(queue.run(task('late')), /unavailable/)
})
