import { useEffect, useMemo, useRef, useState } from 'react'
import { Pencil, Search, Star, Trash2 } from 'lucide-react'
import type { HistoryEntry, Snippet, SnippetInput } from '@shared/types'
import {
  MAX_SNIPPET_NAME,
  MAX_SNIPPET_TAG,
  MAX_SNIPPET_TAGS,
  defaultSnippetName,
  filterSnippets,
  parseTagText
} from '@shared/snippets'
import { api } from '../lib/api'
import { errMsg, toast } from '../lib/util'
import { useApp } from '../store'

// 查询页的「历史 / 收藏」面板，以及新增、编辑收藏的小表单。

/** 收藏的增删改排成一条队列依次执行，避免连续操作时后一次保存覆盖前一次 */
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn)
  queue = next.catch(() => undefined)
  return next
}

export const saveSnippet = (input: SnippetInput) => serial(() => api.snippets.save(input))
const removeSnippet = (id: string) => serial(() => api.snippets.remove(id))

/** 新增收藏时预填的内容；带 id 时为编辑（只改名称和标签） */
export interface SnippetDraft {
  id?: string
  name: string
  sql: string
  tags: string[]
  connectionId?: string
  database?: string
}

export function newSnippetDraft(sql: string, connectionId?: string, database?: string): SnippetDraft {
  return { name: defaultSnippetName(sql), sql: sql.trim(), tags: [], connectionId, database }
}

export function SnippetDialog({ draft, onClose, onSaved }: { draft: SnippetDraft; onClose: () => void; onSaved: (s: Snippet) => void }) {
  const connections = useApp((s) => s.connections)
  const [name, setName] = useState(draft.name)
  const [tagText, setTagText] = useState(draft.tags.join(', '))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const editing = !!draft.id
  const conn = connections.find((c) => c.id === draft.connectionId)

  const submit = async () => {
    if (saving) return
    const tags = parseTagText(tagText)
    if (!name.trim()) return setError('请填写名称')
    if (tags.length > MAX_SNIPPET_TAGS) return setError(`标签最多 ${MAX_SNIPPET_TAGS} 个`)
    const long = tags.find((t) => t.length > MAX_SNIPPET_TAG)
    if (long) return setError(`单个标签不能超过 ${MAX_SNIPPET_TAG} 个字符：${long}`)
    setSaving(true)
    setError(undefined)
    try {
      const input: SnippetInput = editing
        ? { id: draft.id, name, tags }
        : { name, sql: draft.sql, tags, connectionId: draft.connectionId, database: draft.database }
      const saved = await saveSnippet(input)
      toast(editing ? '已更新收藏' : '已加入收藏', 'success')
      onSaved(saved)
    } catch (e) {
      setError(errMsg(e))
      setSaving(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal snippet-dialog"
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return
          // 只关表单：不让 Esc 继续传到 window，否则背后的「历史 / 收藏」面板也会跟着关
          e.stopPropagation()
          onClose()
        }}
      >
        <div className="modal-head">{editing ? '编辑收藏' : '加入收藏'}</div>
        <div className="modal-body">
          <div className="form-row">
            <label>名称</label>
            <input
              className="input"
              autoFocus
              maxLength={MAX_SNIPPET_NAME}
              placeholder="例如：最近 7 天订单统计"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void submit()}
            />
          </div>
          <div className="form-row">
            <label>标签</label>
            <input
              className="input"
              placeholder="可选，用逗号或空格分隔，例如：报表, 订单"
              value={tagText}
              onChange={(e) => setTagText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void submit()}
            />
            <div className="hint">
              最多 {MAX_SNIPPET_TAGS} 个，每个不超过 {MAX_SNIPPET_TAG} 个字符
            </div>
          </div>
          {!editing && (
            <div className="form-row">
              <label>连接</label>
              <span className="muted" style={{ fontSize: 12.5 }}>
                {conn ? `${conn.name}${draft.database ? ` / ${draft.database}` : ''}` : '不绑定连接'}
              </span>
            </div>
          )}
          <pre className="snippet-preview">{draft.sql}</pre>
        </div>
        <div className="modal-foot">
          <span className="grow error-text">{error}</span>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={saving}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

export type LibraryView = 'history' | 'snippets'
let lastView: LibraryView = 'history'

/**
 * 工具栏下方的「历史 / 收藏」面板。点击外部或按 Esc 关闭（打开的收藏表单和确认框不算外部）。
 * reloadKey 变化时重新读取收藏。
 */
export function QueryLibrary(props: {
  /** 面板挂在这个按钮下方（工具栏会横向滚动并裁掉溢出内容，所以面板用 fixed 定位） */
  anchor: HTMLElement | null
  connectionId?: string
  reloadKey: number
  onClose: () => void
  onInsert: (sql: string) => void
  onOpenNew: (s: Snippet) => void
  onFavorite: (h: HistoryEntry) => void
  onEdit: (s: Snippet) => void
}) {
  const { connectionId, reloadKey, onClose } = props
  const connections = useApp((s) => s.connections)
  const [view, setViewState] = useState<LibraryView>(lastView)
  const [history, setHistory] = useState<HistoryEntry[] | null>(null)
  const [snippets, setSnippets] = useState<Snippet[] | null>(null)
  const [query, setQuery] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const setView = (v: LibraryView) => {
    lastView = v
    setViewState(v)
  }

  useEffect(() => {
    void api.history.list(connectionId).then(setHistory, (e) => toast(errMsg(e), 'error'))
  }, [connectionId])

  const loadSnippets = () => serial(() => api.snippets.list()).then(setSnippets, (e) => toast(errMsg(e), 'error'))
  useEffect(() => {
    void loadSnippets()
  }, [reloadKey])

  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (!target || ref.current?.contains(target) || target.closest('.modal-backdrop, .lib-toggle')) return
      closeRef.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) closeRef.current()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      clearTimeout(clickTimer.current)
    }
  }, [])

  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)
  useEffect(() => {
    const place = () => {
      const r = props.anchor?.getBoundingClientRect()
      if (!r) return
      const top = r.bottom + 4
      // 面板不超出视口：高度取 420px 与下方可用高度的较小值
      setPos({ top, left: Math.max(8, Math.min(r.left, window.innerWidth - 528)), maxHeight: Math.max(120, Math.min(420, window.innerHeight - top - 8)) })
    }
    place()
    window.addEventListener('resize', place)
    // 面板是 fixed 定位，工具栏横向滚动后会和按钮错位：滚动时直接关闭。
    // 只比较滚动位置：打开前把按钮滚进视野产生的滚动事件可能在面板挂载后才到，不算
    const toolbar = props.anchor?.closest('.toolbar')
    const startLeft = toolbar?.scrollLeft ?? 0
    const onScroll = () => {
      if (toolbar && toolbar.scrollLeft !== startLeft) closeRef.current()
    }
    toolbar?.addEventListener('scroll', onScroll)
    return () => {
      window.removeEventListener('resize', place)
      toolbar?.removeEventListener('scroll', onScroll)
    }
  }, [props.anchor])

  const shown = useMemo(() => filterSnippets(snippets ?? [], query), [snippets, query])
  const connName = (id?: string) => (id ? connections.find((c) => c.id === id)?.name : undefined)

  const remove = async (s: Snippet) => {
    const ok = await api.ui.confirm({ message: `删除收藏「${s.name}」？`, detail: '删除后无法恢复。', okLabel: '删除', danger: true })
    if (!ok) return
    try {
      await removeSnippet(s.id)
      toast('已删除收藏', 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
    await loadSnippets()
  }

  // 单击插入编辑器、双击在新查询页打开：单击延后执行，双击时取消
  const onItemClick = (s: Snippet) => {
    clearTimeout(clickTimer.current)
    clickTimer.current = setTimeout(() => props.onInsert(s.sql), 250)
  }
  const onItemDoubleClick = (s: Snippet) => {
    clearTimeout(clickTimer.current)
    props.onOpenNew(s)
  }

  return (
    <div ref={ref} className="dropdown lib-panel" style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, maxHeight: pos?.maxHeight, visibility: pos ? 'visible' : 'hidden' }}>
      <div className="lib-head">
        <div className="segmented">
          <button className={view === 'history' ? 'on' : ''} onClick={() => setView('history')}>
            历史
          </button>
          <button className={view === 'snippets' ? 'on' : ''} onClick={() => setView('snippets')}>
            收藏
          </button>
        </div>
        {view === 'snippets' && (
          <div className="lib-search">
            <Search size={13} />
            <input className="input" autoFocus placeholder="按名称、标签或 SQL 搜索" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
        )}
      </div>
      {view === 'history' ? (
        <div className="lib-list">
          {history?.length === 0 && <div className="lib-empty muted">暂无历史</div>}
          {history?.map((h) => (
            <div key={h.id} className="lib-item history-item" title={h.sql} onClick={() => props.onInsert(h.sql)}>
              <div className="lib-item-main">
                <span className="meta">
                  {h.ok ? '✓' : '✗'} {new Date(h.at).toLocaleString()} · {h.database ?? ''}
                </span>
                <span className="lib-sql">{h.sql.replace(/\s+/g, ' ')}</span>
              </div>
              <button
                className="icon-btn lib-action"
                title="加入收藏"
                onClick={(e) => {
                  e.stopPropagation()
                  props.onFavorite(h)
                }}
              >
                <Star size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="lib-list">
          {snippets?.length === 0 && <div className="lib-empty muted">还没有收藏。在工具栏点「收藏」把当前 SQL 存下来</div>}
          {snippets && snippets.length > 0 && shown.length === 0 && <div className="lib-empty muted">没有匹配的收藏</div>}
          {shown.map((s) => {
            const from = s.connectionId && s.connectionId !== connectionId ? connName(s.connectionId) : undefined
            return (
              <div
                key={s.id}
                className="lib-item snippet-item"
                title={`${s.sql}\n\n单击插入编辑器，双击在新查询页打开`}
                onClick={() => onItemClick(s)}
                onDoubleClick={() => onItemDoubleClick(s)}
              >
                <div className="lib-item-main">
                  <div className="snippet-name">
                    <span className="snippet-title">{s.name}</span>
                    {s.tags.map((t) => (
                      <span key={t} className="snippet-tag">
                        {t}
                      </span>
                    ))}
                    {from && <span className="snippet-conn">来自 {from}</span>}
                  </div>
                  <span className="lib-sql">{s.sql.replace(/\s+/g, ' ')}</span>
                </div>
                <button
                  className="icon-btn lib-action"
                  title="重命名 / 改标签"
                  onClick={(e) => {
                    e.stopPropagation()
                    props.onEdit(s)
                  }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  className="icon-btn lib-action"
                  title="删除"
                  onClick={(e) => {
                    e.stopPropagation()
                    void remove(s)
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
