import { readFileSync } from 'node:fs'
import { digest, slotSize } from '../ota-manifest.mjs'
import { utilityImage } from '../utility.mjs'

const image = readFileSync(new URL('.pio/build/slot-check/firmware.bin', import.meta.url))

// M5Launcher interprets this marker at 0x8000 as a bundled partition table
if (!utilityImage(image) || !image.includes('SlotCheck/ADV/1\0') ||
    image.length <= 0x150000 || image.length > slotSize ||
    image.readUIntLE(0x8000, 3) === 0x0150aa) {
  throw new Error('Expected a standalone SlotCheck image sized for the existing ADV slot')
}

const hash = digest(image).toString('hex')
console.log('SlotCheck.bin', image.length, 'bytes')
console.log('SHA-256', hash)
console.log('Expected on ADV', hash.slice(0, 12))
