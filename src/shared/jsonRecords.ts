/**
 * 流式切分 JSON 数据文件（数据导入用）：对象数组 `[{...}, {...}]`，或每行一个对象（NDJSON / JSON Lines）。
 * 只负责把每个元素的原文切出来（带起始行号），元素本身由调用方 JSON.parse，坏元素只影响这一行。
 */

export type JsonLayout = 'array' | 'ndjson'

export interface JsonChunk {
  /** 元素开始的物理行号（从 1 开始） */
  line: number
  text: string
}

const DEFAULT_MAX_ELEMENT = 10_000_000

/** 根据文件开头第一个非空白字符判断布局：`[` 为对象数组，否则按 NDJSON */
export function detectJsonLayout(sample: string): JsonLayout {
  const m = /^﻿?\s*(\S)/.exec(sample)
  return m?.[1] === '[' ? 'array' : 'ndjson'
}

export interface JsonSplitter {
  push(text: string): JsonChunk[]
  end(): JsonChunk[]
}

export function createJsonSplitter(layout: JsonLayout, maxElementChars = DEFAULT_MAX_ELEMENT): JsonSplitter {
  return layout === 'array' ? new JsonArraySplitter(maxElementChars) : new NdjsonSplitter(maxElementChars)
}

/** 每行一个 JSON 值；空行跳过 */
class NdjsonSplitter implements JsonSplitter {
  private buf = ''
  private line = 1
  private first = true
  constructor(private readonly max: number) {}

  push(text: string): JsonChunk[] {
    if (this.first) {
      this.first = false
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    const out: JsonChunk[] = []
    let start = 0
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      const piece = this.buf + text.slice(start, nl)
      this.buf = ''
      this.emit(piece, out)
      start = nl + 1
    }
    this.buf += text.slice(start)
    if (this.buf.length > this.max) throw new Error(`第 ${this.line} 行超过 ${this.max} 个字符`)
    return out
  }

  end(): JsonChunk[] {
    const out: JsonChunk[] = []
    if (this.buf) this.emit(this.buf, out)
    this.buf = ''
    return out
  }

  private emit(piece: string, out: JsonChunk[]): void {
    const t = piece.trim()
    if (t) out.push({ line: this.line, text: t })
    this.line++
  }
}

type ArrayState = 'start' | 'between' | 'element' | 'end'

/** 顶层数组：跟踪字符串和括号深度，切出每个元素的原文 */
class JsonArraySplitter implements JsonSplitter {
  private state: ArrayState = 'start'
  private buf = ''
  private depth = 0
  private inString = false
  private escape = false
  /** 当前元素是对象 / 数组（以括号结束）还是标量（以逗号 / 右括号结束） */
  private container = false
  private line = 1
  private elementLine = 1
  private first = true
  constructor(private readonly max: number) {}

  push(text: string): JsonChunk[] {
    if (this.first) {
      this.first = false
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    const out: JsonChunk[] = []
    let elemStart = this.state === 'element' ? 0 : -1
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (this.state === 'element') {
        if (this.inString) {
          if (this.escape) this.escape = false
          else if (ch === '\\') this.escape = true
          else if (ch === '"') {
            this.inString = false
            if (!this.container && this.depth === 0) {
              // 字符串标量：引号闭合即结束
              this.finish(text.slice(elemStart, i + 1), out)
              elemStart = -1
            }
          }
          if (ch === '\n') this.line++
          continue
        }
        if (ch === '"') this.inString = true
        else if (ch === '{' || ch === '[') this.depth++
        else if (ch === '}' || ch === ']') {
          if (this.container) {
            this.depth--
            if (this.depth === 0) {
              this.finish(text.slice(elemStart, i + 1), out)
              elemStart = -1
            }
          } else {
            // 标量后直接遇到数组结束
            this.finish(text.slice(elemStart, i), out)
            elemStart = -1
            this.state = ch === ']' ? 'end' : this.fail(`第 ${this.line} 行有多余的 ${ch}`)
          }
        } else if (!this.container && (ch === ',' || /\s/.test(ch))) {
          this.finish(text.slice(elemStart, i), out)
          elemStart = -1
        }
        if (ch === '\n') this.line++
        continue
      }
      if (ch === '\n') {
        this.line++
        continue
      }
      if (/\s/.test(ch)) continue
      if (this.state === 'start') {
        if (ch !== '[') this.fail(`第 ${this.line} 行：JSON 文件应以 [ 开头（对象数组），或每行一个对象`)
        this.state = 'between'
        continue
      }
      if (this.state === 'end') this.fail(`第 ${this.line} 行：数组结束后还有多余内容`)
      // between
      if (ch === ',') continue
      if (ch === ']') {
        this.state = 'end'
        continue
      }
      this.state = 'element'
      this.elementLine = this.line
      this.buf = ''
      elemStart = i
      this.container = ch === '{' || ch === '['
      this.depth = this.container ? 1 : 0
      this.inString = ch === '"'
      this.escape = false
    }
    if (this.state === 'element' && elemStart !== -1) {
      this.buf += text.slice(elemStart)
      if (this.buf.length > this.max) this.fail(`第 ${this.elementLine} 行开始的元素超过 ${this.max} 个字符`)
    }
    return out
  }

  end(): JsonChunk[] {
    const out: JsonChunk[] = []
    if (this.state === 'element') {
      if (this.container || this.inString) this.fail(`第 ${this.elementLine} 行开始的元素没有结束`)
      this.finish('', out)
    }
    if (this.state === 'start') this.fail('文件是空的')
    if (this.state !== 'end') this.fail('JSON 数组没有结束（缺少 ]）')
    return out
  }

  private finish(tail: string, out: JsonChunk[]): void {
    const text = (this.buf + tail).trim()
    this.buf = ''
    this.state = 'between'
    if (text) out.push({ line: this.elementLine, text })
  }

  private fail(msg: string): never {
    throw new Error(msg)
  }
}

// ---------------- 保留数字精度的解析 ----------------

/** 十进制数字字面量的规范形式：符号 + 去掉首尾 0 的有效数字 + 小数点位置；用来比较两个写法在数值上是否相等 */
function canonicalNumber(lit: string): string | undefined {
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(lit.trim())
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return undefined
  const intPart = m[2]
  const frac = m[3] ?? ''
  let digits = intPart + frac
  let point = intPart.length + Number(m[4] ?? 0)
  const lead = digits.length - digits.replace(/^0+/, '').length
  digits = digits.slice(lead)
  point -= lead
  digits = digits.replace(/0+$/, '')
  if (digits === '') return '0'
  return `${m[1]}${digits}e${point}`
}

/** 数字原文转成双精度再转回文本后，数值上是否不变（有效位数没有超出双精度、也没有溢出） */
export function numberRoundTrips(lit: string): boolean {
  const n = Number(lit)
  if (!Number.isFinite(n)) return false
  const a = canonicalNumber(lit)
  const b = canonicalNumber(String(n))
  return a !== undefined && a === b
}

type ReviverWithSource = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown

/** 转成双精度会丢精度的数字（超出 2^53 的整数、有效位数过多的小数、溢出）保留原文字符串，其余照常解析 */
const keepPrecision: ReviverWithSource = (_key, value, context) =>
  typeof value === 'number' && context?.source && !numberRoundTrips(context.source) ? context.source : value

/**
 * 不支持 reviver 第三个参数（context.source）的运行时用的退路：解析前按词法把会丢精度的数字字面量改写成字符串。
 * 跳过 JSON 字符串内部。规则与 keepPrecision 相同。
 */
export function quoteBigIntLiterals(text: string): string {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      let j = i + 1
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1
      while (j < n && /[0-9.eE+-]/.test(text[j])) j++
      const lit = text.slice(i, j)
      out += canonicalNumber(lit) !== undefined && !numberRoundTrips(lit) ? `"${lit}"` : lit
      i = j
      continue
    }
    out += ch
    i++
  }
  return out
}

/** 当前运行时的 JSON.parse 是否给 reviver 传原文（V8 11.4 起支持） */
const SOURCE_SUPPORTED = (() => {
  try {
    return JSON.parse('9007199254740993', keepPrecision as never) === '9007199254740993'
  } catch {
    return false
  }
})()

/** 解析一个 JSON 元素；转成双精度会丢精度的数字保留原文字符串 */
export function parseJsonRecord(text: string): unknown {
  return SOURCE_SUPPORTED ? JSON.parse(text, keepPrecision as never) : JSON.parse(quoteBigIntLiterals(text))
}

export const JSON_SOURCE_SUPPORTED = SOURCE_SUPPORTED
