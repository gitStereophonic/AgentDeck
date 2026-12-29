import { AsyncLocalStorage } from 'node:async_hooks'
import { randomInt } from 'node:crypto'
import { record } from './approval-diagnostics.mjs'

// One alert covers all outstanding requests. The low 28 bits identify an
// announcement across reconnects, the high nibble reports speaker state
const mask = 0x0fffffff
const sounds = ['', 'deferred', 'queued', 'muted', 'failed']

export function alertToken(previous) {
  return (previous || randomInt(1, mask)) % mask + 1
}

export function approvalAlert() {
  const log = AsyncLocalStorage.bind(record)
  const start = performance.now()
  let offered = 0, retryAt = 0, sound = '', legacy = false

  function missing() {
    return offered ? 'no_receipt' : legacy ? 'legacy_poll' : 'no_poll'
  }

  const timer = setTimeout(() => log('adv_alert', missing(), start), 10000)
  timer.unref()

  function poll(token, receipt) {
    if (receipt === null) {
      legacy = true

      return false
    }

    const now = performance.now()
    const state = sounds[receipt >>> 28]

    if (offered && (receipt & mask) === offered && state && state !== sound) {
      if (!sound) {
        clearTimeout(timer)
        log('adv_alert', 'received', start)
      }

      sound = state
      log('adv_sound', sound, start)
    }

    if (sound) {
      return false
    }

    if (offered !== token) {
      offered = token
      retryAt = now + 5000
      log('adv_alert', 'offered', start)
    } else if (now >= retryAt) {
      retryAt = now + 10000
      log('adv_alert', 'retry', start)

      return true
    }

    return false
  }

  function close() {
    clearTimeout(timer)
    log('adv_closed', sound || missing(), start)
  }

  return { poll, close, received: () => Boolean(sound) }
}
