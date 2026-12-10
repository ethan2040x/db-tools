import { describe, expect, it } from 'vitest'
import { MAX_BINARY, checkBinary } from '../src/main/binary'

describe('界面传来的二进制内容', () => {
  it('正常的 Uint8Array 原样转成 Buffer（含有偏移的视图）', () => {
    const buf = checkBinary(new Uint8Array([1, 2, 3]))
    expect(Buffer.isBuffer(buf)).toBe(true)
    expect([...buf]).toEqual([1, 2, 3])
    const view = new Uint8Array(new Uint8Array([9, 8, 7, 6]).buffer, 1, 2)
    expect([...checkBinary(view)]).toEqual([8, 7])
    expect([...checkBinary(Buffer.from([5]))]).toEqual([5])
  })

  it('空数据、不是 Uint8Array 时报错', () => {
    expect(() => checkBinary(new Uint8Array(0))).toThrow('格式不对')
    for (const bad of [null, undefined, 'abc', [1, 2], { 0: 1, length: 1 }, new ArrayBuffer(4), new Uint16Array(2)]) {
      expect(() => checkBinary(bad)).toThrow('格式不对')
    }
  })

  it('超过 50 MB 报错，刚好 50 MB 可以', () => {
    expect(MAX_BINARY).toBe(50 * 1024 * 1024)
    expect(checkBinary(new Uint8Array(MAX_BINARY)).byteLength).toBe(MAX_BINARY)
    expect(() => checkBinary(new Uint8Array(MAX_BINARY + 1))).toThrow('过大')
  })
})
