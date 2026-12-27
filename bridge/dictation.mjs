import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const home = process.env.AGENTDECK_WHISPER_HOME
const script = fileURLToPath(new URL('./transcribe.py', import.meta.url))
const appleScript = fileURLToPath(new URL('./dictate.swift', import.meta.url))
let worker

export function startWhisper() {
  if (!home || worker) {
    return worker
  }

  const python = join(home, '.venv', 'bin', 'python')
  const child = spawn(python, ['-I', '-u', script, join(home, 'whisper-large-v3')], {
    env: { ...process.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const output = createInterface({ input: child.stdout })
  const lifetime = new AbortController()

  function stop() {
    if (lifetime.signal.aborted) {
      return
    }

    lifetime.abort()
    worker = undefined

    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }

  child.on('error', stop)
  child.stdin.on('error', stop)
  output.on('error', stop)
  output.once('close', stop)
  worker = { child, output, signal: lifetime.signal, stop }

  return worker
}

// /dictate accepts one recording at a time, with a 35 second client deadline
async function whisper(pcm) {
  const current = startWhisper()

  if (!current) {
    return ''
  }

  const length = Buffer.alloc(4)
  length.writeUInt32LE(pcm.length)
  const signal = AbortSignal.any([current.signal, AbortSignal.timeout(18000)])

  try {
    const reply = once(current.output, 'line', { signal })
    current.child.stdin.write(Buffer.concat([length, pcm]))
    const [line] = await reply
    const text = JSON.parse(line)

    if (typeof text !== 'string') {
      throw new Error('Invalid Whisper response')
    }

    return text.trim()
  } catch {
    // Never let a late response become the next recording's transcript
    current.stop()

    return ''
  }
}

export async function transcribe(pcm) {
  if (!pcm.some(byte => byte !== 0)) {
    return { text: '', engine: 'none' }
  }

  const deadline = performance.now() + 31000
  const text = await whisper(pcm)

  if (text) {
    return { text, engine: 'whisper-large-v3' }
  }

  const timeout = Math.max(1000, Math.ceil(deadline - performance.now()))
  const task = run('/usr/bin/swift', [appleScript], { timeout, killSignal: 'SIGKILL' })
  task.child.stdin.on('error', () => {})
  task.child.stdin.end(pcm)
  const { stdout } = await task

  return { text: stdout.trim(), engine: 'apple-speech' }
}
