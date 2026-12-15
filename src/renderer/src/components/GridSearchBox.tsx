import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import type { GridSearch } from './DataGrid'

/** 结果表格的搜索状态：输入框里的文字防抖后才作为搜索词，避免大结果集每敲一个字都全量扫描 */
export function useGridSearch() {
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [count, setCount] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(input)
      setActive(0)
    }, 120)
    return () => clearTimeout(t)
  }, [input])

  const grid: GridSearch = useMemo(() => ({ query, active, onCount: setCount }), [query, active])
  return {
    input,
    setInput,
    query,
    active,
    setActive,
    count,
    inputRef,
    grid,
    focus: () => {
      inputRef.current?.focus()
      inputRef.current?.select()
    },
    clear: () => {
      setInput('')
      setQuery('')
      setActive(0)
    }
  }
}

export type GridSearchState = ReturnType<typeof useGridSearch>

export function GridSearchBox({ state, placeholder = '搜索结果 (⌘F)' }: { state: GridSearchState; placeholder?: string }) {
  const { input, setInput, query, count, active, setActive, inputRef, clear } = state
  const searching = query.trim().length > 0
  const pending = input !== query
  const current = count ? ((active % count) + count) % count : 0
  const step = (d: 1 | -1) => {
    if (count) setActive(current + d)
  }
  return (
    <div className="grid-search" onMouseDown={(e) => e.stopPropagation()}>
      <Search size={12} color="var(--fg-faint)" />
      <input
        ref={inputRef}
        data-testid="grid-search-input"
        placeholder={placeholder}
        value={input}
        spellCheck={false}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (input) clear()
            else inputRef.current?.blur()
          }
        }}
      />
      {searching && !pending && (
        <span className={`count ${count ? '' : 'none'}`} data-testid="grid-search-count">
          {count ? `${current + 1}/${count}` : '无匹配'}
        </span>
      )}
      {searching && (
        <>
          <button className="icon-btn" title="上一个 (⇧↩)" disabled={!count} onClick={() => step(-1)}>
            <ChevronUp size={13} />
          </button>
          <button className="icon-btn" title="下一个 (↩)" disabled={!count} onClick={() => step(1)}>
            <ChevronDown size={13} />
          </button>
          <button className="icon-btn" title="清除 (Esc)" onClick={clear}>
            <X size={12} />
          </button>
        </>
      )}
    </div>
  )
}
