const pollBudget = 1500
const maxAge = 4200
const reuse = 1000

// The monotonic clock can pause during sleep on macOS
function age(entry) {
  const wall = Date.now() - entry.wall

  return wall < 0 ? maxAge : Math.max(wall, performance.now() - entry.start)
}

// Share the underlying read, never the timeout of a particular poll
export function sessionReader(name, read) {
  let current
  let warnAfter = 0

  function warn(entry, reason) {
    const now = performance.now()

    if (now >= warnAfter) {
      warnAfter = now + 30000
      console.warn(new Date().toISOString(), 'AgentDeck sessions', name, reason, Math.round(age(entry)), 'ms')
    }
  }

  function expire(entry) {
    if (current !== entry) {
      return
    }

    current = undefined

    if (!entry.done) {
      clearTimeout(entry.timer)
      warn(entry, 'slow')
      entry.controller.abort()
      entry.result.resolve(null)
    }
  }

  function start() {
    const entry = {
      start: performance.now(), wall: Date.now(), validFor: maxAge, done: false,
      controller: new AbortController(), result: Promise.withResolvers()
    }
    current = entry
    entry.timer = setTimeout(() => expire(entry), maxAge)

    function finish(rows) {
      if (current !== entry) {
        return
      }

      const elapsed = age(entry)

      if (elapsed >= maxAge) {
        expire(entry)

        return
      }

      clearTimeout(entry.timer)
      entry.done = true
      entry.validFor = elapsed >= pollBudget ? Math.min(maxAge, elapsed + reuse) : reuse

      if (rows === null || elapsed >= pollBudget) {
        warn(entry, rows === null ? 'failed' : 'slow')
      }

      entry.result.resolve(rows)
    }

    Promise.resolve().then(() => read(entry.controller.signal)).then(finish, () => finish(null))
  }

  return async () => {
    if (current && age(current) >= current.validFor) {
      expire(current)
    }

    if (!current) {
      start()
    }

    const entry = current

    if (entry.done) {
      return entry.result.promise
    }

    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        warn(entry, 'slow')
        resolve(null)
      }, pollBudget)
    })

    try {
      return await Promise.race([entry.result.promise, deadline])
    } finally {
      clearTimeout(timer)
    }
  }
}
