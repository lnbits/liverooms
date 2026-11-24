// Reserve core invocation capacity for browser actions. Renew existing policy
// before processing queued new admissions, so join bursts cannot starve it.
export class BackendQueue {
  constructor(limit = 2, capacity = 128) {
    this.limit = limit
    this.capacity = capacity
    this.active = 0
    this.waiting = []
    this.closed = false
  }
  run(task, priority = false) {
    if (this.closed || this.waiting.length >= this.capacity)
      return Promise.reject(Error('Verification queue unavailable.'))
    return new Promise((resolve, reject) => {
      const entry = {task, resolve, reject}
      if (priority) this.waiting.unshift(entry)
      else this.waiting.push(entry)
      this.drain()
    })
  }
  close() {
    this.closed = true
    for (const entry of this.waiting.splice(0))
      entry.reject(Error('Broadcaster stopped.'))
  }
  drain() {
    while (!this.closed && this.active < this.limit && this.waiting.length) {
      const entry = this.waiting.shift()
      this.active++
      Promise.resolve()
        .then(entry.task)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.active--
          this.drain()
        })
    }
  }
}
