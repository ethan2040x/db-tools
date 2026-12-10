// 界面经 IPC 传来的二进制内容（图表 PNG 等）的校验

/** 单次最多接收的字节数 */
export const MAX_BINARY = 50 * 1024 * 1024

/** 必须是非空的 Uint8Array（Buffer 也算），且不超过 MAX_BINARY；返回共享同一内存的 Buffer */
export function checkBinary(data: unknown): Buffer {
  if (!(data instanceof Uint8Array) || data.byteLength === 0) throw new Error('文件内容格式不对')
  if (data.byteLength > MAX_BINARY) throw new Error('文件内容过大')
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}
