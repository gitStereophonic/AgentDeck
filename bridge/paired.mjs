import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// Keep the two device-only actions separate even on loopback
export function deviceProof(pairKey, path, body) {
  return createHmac('sha256', pairKey).update('AgentDeck' + path + '/v1\n').update(body).digest('hex')
}

export async function verifyDevice(path, body, proof) {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) {
    return false
  }

  const key = await readFile(new URL('../firmware/.agentdeck/key', import.meta.url)).catch(() => null)

  return key?.length === 32 && timingSafeEqual(Buffer.from(deviceProof(key, path, body)), Buffer.from(proof))
}
