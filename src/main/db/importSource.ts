import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ImportEncoding, ImportFileInfo, ImportFormat, ImportParseOptions, ImportPreview, ImportPreviewRequest } from '@shared/types'
import { CsvParser, detectDelimiter } from '@shared/csv'
import { createJsonSplitter, detectJsonLayout, parseJsonRecord, type JsonLayout } from '@shared/jsonRecords'
import { inferKind } from '@shared/importing'

export const PREVIEW_ROWS = 50
/** 预览最多读这么多字节（有界内存：大文件只看开头） */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024
const SAMPLE_BYTES = 64 * 1024
const READ_CHUNK = 256 * 1024

/**
 * 导入文件的登记处：文件路径只能来自主进程的打开文件对话框。
 * 对话框选中后登记一个随机 token 交给界面，之后的预览、导入只接受 token，界面无法让主进程读任意路径。
 */
export class ImportFiles {
  private files = new Map<string, { path: string; name: string; size: number }>()

  async register(path: string): Promise<ImportFileInfo> {
    const st = await stat(path)
    if (!st.isFile()) throw new Error('请选择一个文件')
    const token = randomUUID()
    const info = { path, name: basename(path), size: st.size }
    this.files.set(token, info)
    return { token, name: info.name, size: info.size }
  }

  resolve(token: unknown): { path: string; name: string; size: number } {
    const f = typeof token === 'string' ? this.files.get(token) : undefined
    if (!f) throw new Error('只能导入通过「选择文件」对话框选中的文件，请重新选择文件')
    return f
  }
}

/** UTF-8 解码失败（非法字节序列）时判为 GBK */
export function detectEncoding(sample: Uint8Array): ImportEncoding {
  if (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) return 'utf-8'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true })
    return 'utf-8'
  } catch {
    return 'gbk'
  }
}

export function detectFormat(name: string, sampleText: string): ImportFormat {
  const ext = extname(name).toLowerCase()
  if (['.json', '.ndjson', '.jsonl'].includes(ext)) return 'json'
  if (['.csv', '.tsv', '.txt'].includes(ext)) return 'csv'
  return /^﻿?\s*[[{]/.test(sampleText) ? 'json' : 'csv'
}

async function readHead(path: string, bytes: number): Promise<Uint8Array> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/** 文件里的一条原始记录：CSV 的字段数组（blank 为空行），或 JSON 元素的原文 */
export type RawRecord = { line: number; fields: string[]; blank?: boolean; json?: undefined } | { line: number; json: string; fields?: undefined; blank?: undefined }

/** 文件内容不是所选编码：不是某一行的问题，整个任务中止 */
export class EncodingError extends Error {}

export const JSON_SHAPE_ERROR = 'JSON 应为对象数组，或每行一个对象'

function encodingError(encoding: ImportEncoding): EncodingError {
  return new EncodingError(
    encoding === 'utf-8'
      ? '文件里有非 UTF-8 字节，可能是 GBK，请切换编码后重试'
      : '文件里有不是 GBK 编码的字节，可能是 UTF-8，请切换编码后重试'
  )
}

/**
 * 按流读取文件，逐条产出原始记录。内存占用有界：一次只持有一个读取块和当前未完成的记录。
 * signal 中止后在下一个读取块前停止；onBytes 报告已读字节数（进度用）。
 */
export async function* readRawRecords(
  path: string,
  opts: ImportParseOptions,
  signal?: AbortSignal,
  onBytes?: (bytesRead: number) => void
): AsyncGenerator<RawRecord> {
  // fatal：遇到不属于所选编码的字节就中止，不把替换字符（U+FFFD）悄悄写进库
  const decoder = new TextDecoder(opts.encoding, { fatal: true })
  const decode = (chunk?: Buffer): string => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode()
    } catch {
      throw encodingError(opts.encoding)
    }
  }
  let csv: CsvParser | undefined
  let json: ReturnType<typeof createJsonSplitter> | undefined
  if (opts.format === 'csv') csv = new CsvParser({ delimiter: opts.delimiter, keepBlankLines: true })
  let bytes = 0
  const stream = createReadStream(path, { highWaterMark: READ_CHUNK })
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (signal?.aborted) return
      bytes += chunk.length
      onBytes?.(bytes)
      const text = decode(chunk)
      if (csv) {
        for (const r of csv.push(text)) yield { line: r.line, fields: r.fields, blank: r.blank }
      } else {
        json ??= createJsonSplitter(detectJsonLayout(text))
        for (const r of json.push(text)) yield { line: r.line, json: r.text }
      }
    }
    if (signal?.aborted) return
    const tail = decode()
    if (csv) {
      for (const r of [...csv.push(tail), ...csv.end()]) yield { line: r.line, fields: r.fields, blank: r.blank }
    } else {
      json ??= createJsonSplitter(detectJsonLayout(tail))
      for (const r of [...json.push(tail), ...json.end()]) yield { line: r.line, json: r.text }
    }
  } finally {
    stream.destroy()
  }
}

/** 一条数据行：values 与文件列对齐（CSV 为字符串，JSON 为原始值）；解析失败时给出 error */
export type SourceRow = { line: number; values: unknown[]; error?: undefined } | { line: number; error: string; values?: undefined }

/**
 * 导入时逐行读取：CSV 跳过表头并检查列数；JSON 按 fileColumns 的键取值（预览里没出现过的键不导入）。
 */
export async function* readSourceRows(
  path: string,
  opts: ImportParseOptions,
  fileColumns: string[],
  signal?: AbortSignal,
  onBytes?: (bytesRead: number) => void
): AsyncGenerator<SourceRow> {
  let first = true
  for await (const rec of readRawRecords(path, opts, signal, onBytes)) {
    if (rec.fields) {
      // 空行：只有一列时是一个空值，否则跳过（表头之前的空行也跳过）
      if (rec.blank && (first || fileColumns.length !== 1)) continue
      if (first && opts.hasHeader) {
        first = false
        continue
      }
      first = false
      if (rec.fields.length !== fileColumns.length) {
        yield { line: rec.line, error: `列数不一致：应为 ${fileColumns.length} 列，这一行有 ${rec.fields.length} 列` }
        continue
      }
      yield { line: rec.line, values: rec.fields }
      continue
    }
    let obj: unknown
    try {
      obj = parseJsonRecord(rec.json)
    } catch (e) {
      yield { line: rec.line, error: `不是合法的 JSON：${e instanceof Error ? e.message : String(e)}` }
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      yield { line: rec.line, error: `不是 JSON 对象（${JSON_SHAPE_ERROR}）` }
      continue
    }
    const o = obj as Record<string, unknown>
    yield { line: rec.line, values: fileColumns.map((k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined)) }
  }
}

/** 文件列名：空名改成 column_N，重名加后缀 _2、_3… */
export function uniqueColumnNames(names: string[]): string[] {
  const seen = new Set<string>()
  return names.map((raw, i) => {
    let base = raw.trim() || `column_${i + 1}`
    if (base.length > 128) base = base.slice(0, 128)
    let name = base
    for (let k = 2; seen.has(name.toLowerCase()); k++) name = `${base}_${k}`
    seen.add(name.toLowerCase())
    return name
  })
}

function displayValue(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 预览：探测编码、格式、分隔符，读取前 50 行（最多读 4 MB） */
export async function previewFile(file: { path: string; name: string; size: number }, req: ImportPreviewRequest): Promise<ImportPreview> {
  const head = await readHead(file.path, SAMPLE_BYTES)
  const encoding = req.encoding ?? detectEncoding(head)
  const sampleText = new TextDecoder(encoding).decode(head, { stream: true })
  const format = req.format ?? detectFormat(file.name, sampleText)
  const delimiter = req.delimiter ?? (format === 'csv' ? detectDelimiter(sampleText.replace(/^﻿/, '')) : ',')
  const hasHeader = req.hasHeader ?? true
  const opts: ImportParseOptions = { format, encoding, delimiter, hasHeader }
  const jsonLayout: JsonLayout | undefined = format === 'json' ? detectJsonLayout(sampleText) : undefined

  const abort = new AbortController()
  let bytes = 0
  const csvRows: { line: number; fields: string[]; blank?: boolean }[] = []
  let header: string[] | undefined
  const jsonRows: { line: number; value: unknown }[] = []
  let complete = true
  try {
    for await (const rec of readRawRecords(file.path, opts, abort.signal, (b) => (bytes = b))) {
      if (rec.fields) {
        if (rec.blank && !header && csvRows.length === 0) continue
        if (opts.hasHeader && !header) header = rec.fields
        else csvRows.push({ line: rec.line, fields: rec.fields, blank: rec.blank })
      } else {
        let value: unknown
        try {
          value = parseJsonRecord(rec.json)
        } catch {
          value = undefined
        }
        jsonRows.push({ line: rec.line, value })
      }
      if (csvRows.length + jsonRows.length >= PREVIEW_ROWS || bytes >= PREVIEW_MAX_BYTES) {
        complete = false
        break
      }
    }
  } catch (e) {
    // 预览只读开头：后面的结构错误（引号未闭合等）留到导入时报告；开头就读不出记录、或编码不对时报错
    if (e instanceof EncodingError || (csvRows.length + jsonRows.length === 0 && !header)) throw e
    complete = false
  }

  if (format === 'csv') {
    const width = Math.max(header?.length ?? 0, ...csvRows.filter((r) => !r.blank).map((r) => r.fields.length), 0)
    // 空行只有在一列的文件里才是数据（空值）
    if (width !== 1) {
      for (let k = csvRows.length - 1; k >= 0; k--) if (csvRows[k].blank) csvRows.splice(k, 1)
    }
    const columns = uniqueColumnNames(header ?? Array.from({ length: width }, (_, i) => `column_${i + 1}`))
    const rows = csvRows.map((r) => columns.map((_, i) => (i < r.fields.length ? r.fields[i] : null)))
    return {
      ...opts,
      token: req.token,
      name: file.name,
      size: file.size,
      columns,
      rows,
      lines: csvRows.map((r) => r.line),
      kinds: columns.map((_, i) => inferKind(rows.map((r) => r[i]))),
      complete
    }
  }

  const keys: string[] = []
  const seen = new Set<string>()
  for (const r of jsonRows) {
    if (r.value && typeof r.value === 'object' && !Array.isArray(r.value)) {
      for (const k of Object.keys(r.value)) {
        if (!seen.has(k)) {
          seen.add(k)
          keys.push(k)
        }
      }
    }
  }
  if (keys.length === 0) throw new Error(`${JSON_SHAPE_ERROR}：预览的前 ${jsonRows.length} 个元素里没有找到对象的键`)
  const objects = jsonRows.map((r) => (r.value && typeof r.value === 'object' && !Array.isArray(r.value) ? (r.value as Record<string, unknown>) : {}))
  return {
    ...opts,
    token: req.token,
    name: file.name,
    size: file.size,
    columns: keys,
    rows: objects.map((o) => keys.map((k) => displayValue(o[k]))),
    lines: jsonRows.map((r) => r.line),
    kinds: keys.map((k) => inferKind(objects.map((o) => o[k]))),
    jsonLayout,
    complete
  }
}
