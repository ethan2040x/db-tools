/**
 * 流式 CSV 解析（数据导入用）。按块喂入已解码的文本，逐条吐出完整记录，不把整个文件留在内存里。
 * 支持：双引号包裹的字段、引号内的换行和分隔符、"" 转义、开头的 BOM、自定义分隔符、空行跳过。
 * 行号按物理行计算：一条记录的行号是它开始的那一行（引号内换行的记录也用起始行号）。
 */

export type CsvDelimiter = ',' | ';' | '\t'

export const CSV_DELIMITERS: { value: CsvDelimiter; label: string }[] = [
  { value: ',', label: '逗号' },
  { value: ';', label: '分号' },
  { value: '\t', label: '制表符' }
]

export interface CsvRecord {
  /** 记录开始的物理行号（从 1 开始） */
  line: number
  fields: string[]
  /** 空行（只在 keepBlankLines 时产出，fields 为 ['']）：只有一列的文件里它是一个空值 */
  blank?: boolean
}

export interface CsvParserOptions {
  delimiter: string
  /** 单条记录允许的最大字符数，超过时报错（多半是引号没有闭合），默认 1000 万 */
  maxRecordChars?: number
  /** 空行也产出一条 blank 记录（由调用方按列数决定是空值还是跳过）；默认跳过 */
  keepBlankLines?: boolean
}

const QUOTE = '"'
const DEFAULT_MAX_RECORD = 10_000_000

export class CsvParser {
  private readonly delimiter: string
  private readonly maxRecordChars: number
  private readonly keepBlank: boolean
  private fields: string[] = []
  private field = ''
  /** 当前字段是否以引号开头 */
  private quoted = false
  /** 是否在引号内 */
  private inQuotes = false
  /** 刚读到一个引号（在引号内时，可能是闭合，也可能是 "" 转义的前半个） */
  private quotePending = false
  /** 上一块以 \r 结尾：下一块开头的 \n 属于同一个换行 */
  private pendingCR = false
  /** 引号内上一个字符是 \r */
  private quotedCR = false
  /** 当前记录是否已有内容（用于跳过空行） */
  private started = false
  private recordChars = 0
  private line = 1
  private recordLine = 1
  private first = true

  constructor(opts: CsvParserOptions) {
    if (!opts.delimiter || opts.delimiter.length !== 1 || opts.delimiter === QUOTE || opts.delimiter === '\n' || opts.delimiter === '\r') {
      throw new Error('分隔符必须是单个字符，且不能是引号或换行')
    }
    this.delimiter = opts.delimiter
    this.maxRecordChars = opts.maxRecordChars ?? DEFAULT_MAX_RECORD
    this.keepBlank = !!opts.keepBlankLines
  }

  /** 喂入一块文本，返回这块里已经完整的记录 */
  push(text: string): CsvRecord[] {
    const out: CsvRecord[] = []
    let i = 0
    if (this.first) {
      this.first = false
      if (text.charCodeAt(0) === 0xfeff) i = 1
    }
    const n = text.length
    const d = this.delimiter
    while (i < n) {
      const ch = text[i]
      if (this.pendingCR) {
        this.pendingCR = false
        if (ch === '\n') {
          i++
          continue
        }
      }
      if (this.inQuotes) {
        if (this.quotePending) {
          this.quotePending = false
          if (ch === QUOTE) {
            // "" 转义
            this.field += QUOTE
            i++
            continue
          }
          // 引号闭合，按引号外处理当前字符
          this.inQuotes = false
          continue
        }
        // 快速路径：直接找下一个引号，中间的内容（含换行）整体追加
        const next = text.indexOf(QUOTE, i)
        const end = next === -1 ? n : next
        const chunk = text.slice(i, end)
        this.countLines(chunk)
        this.field += chunk
        this.grow(chunk.length)
        i = end
        if (next !== -1) {
          this.quotedCR = false
          this.quotePending = true
          i++
        }
        continue
      }
      if (ch === d) {
        this.endField()
        this.started = true
        i++
        continue
      }
      if (ch === '\n' || ch === '\r') {
        if (this.started || this.field.length > 0 || this.fields.length > 0 || this.quoted) {
          this.endField()
          out.push({ line: this.recordLine, fields: this.fields })
          this.fields = []
          this.recordChars = 0
        } else if (this.keepBlank) {
          out.push({ line: this.recordLine, fields: [''], blank: true })
        }
        this.started = false
        this.line++
        this.recordLine = this.line
        if (ch === '\r') {
          if (i + 1 < n) {
            if (text[i + 1] === '\n') i++
          } else {
            this.pendingCR = true
          }
        }
        i++
        continue
      }
      if (ch === QUOTE && this.field.length === 0 && !this.quoted) {
        this.quoted = true
        this.inQuotes = true
        this.started = true
        i++
        continue
      }
      // 普通字符（引号外）：一直读到分隔符、换行（宽松处理字段中间的引号，按普通字符保留）
      let j = i
      while (j < n) {
        const c = text[j]
        if (c === d || c === '\n' || c === '\r') break
        j++
      }
      const chunk = text.slice(i, j)
      this.field += chunk
      this.grow(chunk.length)
      this.started = true
      i = j
    }
    return out
  }

  /** 输入结束：吐出最后一条没有换行结尾的记录；引号没有闭合时报错 */
  end(): CsvRecord[] {
    if (this.inQuotes && !this.quotePending) {
      throw new Error(`第 ${this.recordLine} 行开始的字段引号没有闭合`)
    }
    this.inQuotes = false
    this.quotePending = false
    if (this.started || this.field.length > 0 || this.fields.length > 0 || this.quoted) {
      this.endField()
      const rec = { line: this.recordLine, fields: this.fields }
      this.fields = []
      this.started = false
      return [rec]
    }
    return []
  }

  private endField(): void {
    this.fields.push(this.field)
    this.field = ''
    this.quoted = false
  }

  private countLines(s: string): void {
    // 引号内的 \r\n 算一个换行（可能跨块），单独的 \r 也算
    for (let k = 0; k < s.length; k++) {
      const c = s.charCodeAt(k)
      if (c === 13) this.line++
      else if (c === 10 && !this.quotedCR) this.line++
      this.quotedCR = c === 13
    }
  }

  private grow(len: number): void {
    this.recordChars += len
    if (this.recordChars > this.maxRecordChars) {
      throw new Error(`第 ${this.recordLine} 行开始的记录超过 ${this.maxRecordChars} 个字符，可能是引号没有闭合或分隔符设置不对`)
    }
  }
}

/** 一次性解析一段文本（测试和预览用） */
export function parseCsv(text: string, delimiter: string): CsvRecord[] {
  const p = new CsvParser({ delimiter })
  return [...p.push(text), ...p.end()]
}

/**
 * 从文件开头的一段样本里探测分隔符：用逗号、分号、制表符分别解析前若干条记录，
 * 优先选每条记录列数一致且大于 1 的那个（列数多者优先），都不一致时选平均列数最多的，默认逗号。
 */
export function detectDelimiter(sample: string): CsvDelimiter {
  // 样本可能在一条记录中间截断：只用到最后一个换行为止的部分
  const cut = Math.max(sample.lastIndexOf('\n'), sample.lastIndexOf('\r'))
  const text = cut > 0 ? sample.slice(0, cut) : sample
  let best: { d: CsvDelimiter; consistent: boolean; cols: number } | undefined
  for (const { value: d } of CSV_DELIMITERS) {
    let records: CsvRecord[]
    try {
      const p = new CsvParser({ delimiter: d })
      records = p.push(text).slice(0, 20)
      if (records.length === 0) records = p.end()
    } catch {
      continue
    }
    if (records.length === 0) continue
    const counts = records.map((r) => r.fields.length)
    const consistent = counts.every((c) => c === counts[0]) && counts[0] > 1
    const cols = consistent ? counts[0] : counts.reduce((a, b) => a + b, 0) / counts.length
    if (cols <= 1) continue
    if (!best || (consistent && !best.consistent) || (consistent === best.consistent && cols > best.cols)) best = { d, consistent, cols }
  }
  return best?.d ?? ','
}
