import { describe, expect, it } from 'vitest'
import { base64ToBytes, bytesToBase64 } from '../bytes-base64'

describe('bytes-base64', () => {
  it('round-trips every byte value', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes))
  })

  it('round-trips a payload larger than one encode chunk', () => {
    const bytes = Uint8Array.from({ length: 0x8000 * 3 + 5 }, (_, i) => (i * 31) % 256)
    const out = base64ToBytes(bytesToBase64(bytes))
    expect(out.byteLength).toBe(bytes.byteLength)
    expect(out.every((b, i) => b === bytes[i])).toBe(true)
  })

  it('round-trips empty input', () => {
    expect(base64ToBytes(bytesToBase64(new Uint8Array())).byteLength).toBe(0)
  })
})
