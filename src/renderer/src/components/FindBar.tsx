import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'

/** 最多高亮的匹配数，超过后计数显示为「N+」 */
export const MAX_FIND_MATCHES = 2000

/** 不算作「段落边界」的行内元素：跨这些元素的文字可以连起来匹配（例如语法高亮切开的 SQL） */
const INLINE_TAGS = new Set(['SPAN', 'CODE', 'STRONG', 'EM', 'B', 'I', 'A', 'MARK', 'KBD', 'SMALL', 'SUB', 'SUP', 'U', 'S', 'DEL', 'INS', 'ABBR', 'Q', 'TIME'])
/** 不参与查找的区域：查找栏自己、输入控件、提示条 */
const SKIP_SELECTOR = '.find-bar, textarea, input, select, option, script, style, noscript, .toast-wrap, [data-find-skip]'

function blockOf(el: Element): Element {
  let e: Element = el
  while (INLINE_TAGS.has(e.tagName) && e.parentElement) e = e.parentElement
  return e
}

/**
 * 在 root 下所有可见文字里查找 needle（不区分大小写），返回每个匹配的 Range（按文档顺序）。
 * 同一个块级元素里的文字连起来匹配，不同块之间不会连成一个匹配。
 */
export function findRanges(root: Element, needle: string, limit = MAX_FIND_MATCHES): { ranges: Range[]; capped: boolean } {
  const q = needle.toLowerCase()
  if (!q) return { ranges: [], capped: false }
  const visible = new Map<Element, boolean>()
  const isVisible = (el: Element) => {
    let v = visible.get(el)
    if (v === undefined) {
      v = typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkVisibilityCSS: true } as CheckVisibilityOptions) : true
      visible.set(el, v)
    }
    return v
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement
      if (!p || !node.nodeValue) return NodeFilter.FILTER_REJECT
      if (p.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT
      return isVisible(p) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    }
  })

  const ranges: Range[] = []
  // 一个块里的文字段：拼起来的文本 + 每个文本节点在其中的起点
  let nodes: Text[] = []
  let starts: number[] = []
  let text = ''
  let block: Element | null = null

  const flush = (): boolean => {
    if (text.length >= q.length) {
      let from = 0
      for (;;) {
        const at = text.indexOf(q, from)
        if (at < 0) break
        const end = at + q.length
        const si = locate(starts, at)
        const ei = locate(starts, end - 1)
        const r = document.createRange()
        r.setStart(nodes[si], at - starts[si])
        r.setEnd(nodes[ei], end - starts[ei])
        ranges.push(r)
        if (ranges.length >= limit) return true
        from = end
      }
    }
    nodes = []
    starts = []
    text = ''
    return false
  }

  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const b = blockOf(n.parentElement!)
    if (b !== block) {
      if (flush()) return { ranges, capped: true }
      block = b
    }
    const raw = n.nodeValue ?? ''
    const lower = raw.toLowerCase()
    nodes.push(n)
    starts.push(text.length)
    // 极少数字符小写后长度会变，这时按原文匹配，保证偏移量对得上
    text += lower.length === raw.length ? lower : raw
  }
  const capped = flush()
  return { ranges, capped }
}

/** 二分：offset 落在哪个文本节点里 */
function locate(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** 把 range 滚动到它所在的各级滚动容器的可见区域里（留出边距，避开吸顶表头） */
function reveal(range: Range): void {
  let el: HTMLElement | null = range.startContainer.parentElement
  const margin = 40
  while (el && el !== document.documentElement) {
    const st = getComputedStyle(el)
    const sy = /(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight
    const sx = /(auto|scroll|overlay)/.test(st.overflowX) && el.scrollWidth > el.clientWidth
    if (sy || sx) {
      const rect = range.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      if (sy) {
        if (rect.top < box.top + margin) el.scrollTop -= box.top + margin - rect.top
        else if (rect.bottom > box.bottom - margin / 2) el.scrollTop += rect.bottom - (box.bottom - margin / 2)
      }
      if (sx) {
        if (rect.left < box.left + margin) el.scrollLeft -= box.left + margin - rect.left
        else if (rect.right > box.right - margin) el.scrollLeft += rect.right - (box.right - margin)
      }
    }
    el = el.parentElement
  }
}

const HIT = 'find-hit'
const CURRENT = 'find-current'

function paint(ranges: Range[], active: number): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return
  const cur = ranges[active]
  const all = new Highlight(...ranges.filter((_, i) => i !== active))
  CSS.highlights.set(HIT, all)
  if (cur) {
    const h = new Highlight(cur)
    h.priority = 1
    CSS.highlights.set(CURRENT, h)
  } else CSS.highlights.delete(CURRENT)
}

function clearPaint(): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return
  CSS.highlights.delete(HIT)
  CSS.highlights.delete(CURRENT)
}

/**
 * 全局查找（⌘F）：在界面上所有可见文字里查找关键字并高亮。
 * 焦点在 SQL 编辑器（CodeMirror 自带查找）或带搜索框的结果表格里时，⌘F 交给它们处理。
 */
export function FindBar() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [count, setCount] = useState(0)
  const [capped, setCapped] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const activeRef = useRef(0)
  activeRef.current = active

  /** 每按一次 ⌘F 加一：触发聚焦并全选查找框 */
  const [focusTick, setFocusTick] = useState(0)
  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open, focusTick])

  const close = useCallback(() => {
    setOpen(false)
    clearPaint()
    rangesRef.current = []
    setCount(0)
  }, [])

  /** 重新查找；scroll 为 true 时把当前项滚动到可见区域 */
  const run = useCallback((q: string, idx: number, scroll: boolean) => {
    const { ranges, capped } = q ? findRanges(document.body, q) : { ranges: [], capped: false }
    rangesRef.current = ranges
    const next = ranges.length ? ((idx % ranges.length) + ranges.length) % ranges.length : 0
    setCount(ranges.length)
    setCapped(capped)
    setActive(next)
    paint(ranges, next)
    if (scroll && ranges[next]) reveal(ranges[next])
  }, [])

  // ⌘F 打开；⌘G / ⇧⌘G 在查找栏打开时切换匹配项
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'f' && !e.shiftKey) {
        // 已被编辑器或结果表格处理（它们会 preventDefault）
        if (e.defaultPrevented) return
        const t = e.target as Element | null
        if (t?.closest?.('.cm-editor')) return
        e.preventDefault()
        setOpen(true)
        setFocusTick((n) => n + 1)
      } else if (key === 'g' && open) {
        e.preventDefault()
        run(query, activeRef.current + (e.shiftKey ? -1 : 1), true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, query, run])

  // 输入变化：防抖后重新查找，从第一个匹配开始
  useEffect(() => {
    if (!open) return
    const t = setTimeout(() => run(query, 0, true), 120)
    return () => clearTimeout(t)
  }, [open, query, run])

  // 界面内容变化（AI 回答流式输出、切换标签页、表格滚动等）：重新查找，保持当前序号，不滚动
  useEffect(() => {
    if (!open || !query) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const mo = new MutationObserver((records) => {
      if (records.every((r) => (r.target instanceof Element ? r.target : r.target.parentElement)?.closest('.find-bar'))) return
      clearTimeout(timer)
      timer = setTimeout(() => run(query, activeRef.current, false), 150)
    })
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] })
    return () => {
      mo.disconnect()
      clearTimeout(timer)
    }
  }, [open, query, run])

  useEffect(() => () => clearPaint(), [])

  if (!open) return null
  const step = (d: 1 | -1) => run(query, active + d, true)
  const searching = query.length > 0

  return (
    <div className="find-bar" data-testid="find-bar" onMouseDown={(e) => e.stopPropagation()}>
      <Search size={13} color="var(--fg-faint)" />
      <input
        ref={inputRef}
        data-testid="find-input"
        placeholder="在界面中查找"
        value={query}
        spellCheck={false}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close()
          }
        }}
      />
      <span className={`count ${searching && count === 0 ? 'none' : ''}`} data-testid="find-count">
        {searching ? (count ? `${active + 1}/${count}${capped ? '+' : ''}` : '无匹配') : ''}
      </span>
      <button className="icon-btn" title="上一个 (⇧↩ / ⇧⌘G)" disabled={!count} onClick={() => step(-1)}>
        <ChevronUp size={14} />
      </button>
      <button className="icon-btn" title="下一个 (↩ / ⌘G)" disabled={!count} onClick={() => step(1)}>
        <ChevronDown size={14} />
      </button>
      <button className="icon-btn" title="关闭 (Esc)" onClick={close}>
        <X size={14} />
      </button>
    </div>
  )
}
