import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Braces, FlaskConical, ListTree, Loader2, Sparkles } from 'lucide-react'
import type { ExplainResponse } from '@shared/types'
import { fmtCost, fmtRows, formatRawPlan, parsePlan, type ParsedPlan, type PlanNode } from '@shared/explain'
import { formatDuration } from '../lib/util'

// 执行计划视图：普通 DOM 画的缩进树（带连线），节点按自身代价占比着色，问题节点带警示标记，点击看原始属性。
// 节点里的表名、条件等都作为文本节点输出（React 默认转义），不拼 HTML。

export interface PlanState {
  /** 被解释的语句 */
  sql: string
  analyze: boolean
  loading: boolean
  response?: ExplainResponse
  error?: string
}

/** 代价占比 → 着色档位 */
function heat(share: number | undefined): number {
  if (share === undefined || share < 0.05) return 0
  if (share < 0.2) return 1
  if (share < 0.5) return 2
  return 3
}

function findNode(n: PlanNode, id: string): PlanNode | undefined {
  if (n.id === id) return n
  for (const c of n.children) {
    const hit = findNode(c, id)
    if (hit) return hit
  }
  return undefined
}

function attrText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function TreeNode({ node, selected, onSelect }: { node: PlanNode; selected: string | undefined; onSelect: (id: string) => void }) {
  const pct = node.costShare !== undefined ? Math.round(node.costShare * 100) : undefined
  return (
    <div className="plan-node-wrap">
      <div
        className={`plan-node heat-${heat(node.costShare)} ${selected === node.id ? 'selected' : ''} ${node.issues.length ? 'has-issue' : ''}`}
        onClick={() => onSelect(node.id)}
        data-node-id={node.id}
      >
        {node.issues.length > 0 && (
          <span className="plan-issue" title={node.issues.map((i) => i.message).join('\n')}>
            <AlertTriangle size={12} />
          </span>
        )}
        <span className="plan-op">{node.op}</span>
        {node.table && <span className="plan-table">{node.table}</span>}
        {node.index && <span className="plan-index">索引 {node.index}</span>}
        <span className="plan-metrics">
          {node.rows !== undefined && <span title="预估行数">行 {fmtRows(node.rows)}</span>}
          {node.actualRows !== undefined && (
            <span title="实际行数（每次循环）">
              实际 {fmtRows(node.actualRows)}
              {node.loops && node.loops > 1 ? ` ×${node.loops}` : ''}
            </span>
          )}
          {node.cost !== undefined && <span title="代价">代价 {fmtCost(node.cost)}</span>}
          {pct !== undefined && (
            <span className="plan-share" title={`自身代价占整个计划的 ${pct}%`}>
              <i style={{ width: `${Math.max(pct, 2)}%` }} />
              <em>{pct}%</em>
            </span>
          )}
        </span>
      </div>
      {node.filter && <div className="plan-filter mono">{node.filter}</div>}
      {node.children.length > 0 && (
        <div className="plan-children">
          {node.children.map((c) => (
            <TreeNode key={c.id} node={c} selected={selected} onSelect={onSelect} />
          ))}
        </div>
      )}
    </div>
  )
}

function NodeDetail({ node }: { node: PlanNode }) {
  return (
    <div className="plan-detail">
      <div className="plan-detail-head">{node.op}</div>
      {node.issues.map((i, k) => (
        <div key={k} className="plan-detail-issue">
          <AlertTriangle size={12} /> {i.message}
        </div>
      ))}
      {node.extra.length > 0 && <div className="plan-detail-extra">{node.extra.join(' · ')}</div>}
      <table className="plan-attrs">
        <tbody>
          {Object.entries(node.raw).map(([k, v]) => (
            <tr key={k}>
              <th>{k}</th>
              <td className="mono">{attrText(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function PlanView({
  state,
  canAnalyze,
  onAnalyze,
  onDiagnose
}: {
  state: PlanState
  /** 是否提供「带 ANALYZE」：只有 PostgreSQL 且语句通过只读检查 */
  canAnalyze: boolean
  onAnalyze: () => void
  onDiagnose: (plan: ParsedPlan) => void
}) {
  const res = state.response
  const parsed = useMemo(() => (res ? parsePlan(res.dialect, res.raw, res.analyze) : undefined), [res])
  const plan = parsed?.ok ? parsed.plan : undefined
  const [view, setView] = useState<'tree' | 'raw'>('tree')
  const [selected, setSelected] = useState<string | undefined>()
  // 换了一份计划就回到树视图、默认选中根节点
  useEffect(() => {
    setView('tree')
    setSelected(plan?.root.id)
  }, [plan])
  const rawText = useMemo(() => (res ? formatRawPlan(res.dialect, res.raw) : ''), [res])
  const showRaw = view === 'raw' || (parsed !== undefined && !parsed.ok)
  const node = plan && selected ? findNode(plan.root, selected) : undefined

  if (state.loading) {
    return (
      <div className="messages">
        <div className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <Loader2 size={14} className="spin" /> 正在获取执行计划{state.analyze ? '（ANALYZE 会真正执行这条语句）' : ''}…
        </div>
      </div>
    )
  }
  if (state.error || !res) {
    return (
      <div className="messages">
        <div className="msg-item">
          <div className="sql">{state.sql}</div>
          <div className="error-text" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
            {state.error ?? '没有执行计划'}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="plan-view">
      <div className="plan-bar">
        <div className="segmented">
          <button className={!showRaw ? 'on' : ''} onClick={() => setView('tree')} disabled={!plan} title="树状展示">
            <ListTree size={12} /> 树
          </button>
          <button className={showRaw ? 'on' : ''} onClick={() => setView('raw')} title="数据库返回的原始输出">
            <Braces size={12} /> 原始输出
          </button>
        </div>
        <span className="plan-summary muted">
          {res.analyze ? 'EXPLAIN ANALYZE' : 'EXPLAIN'}
          {plan?.totalCost !== undefined && ` · 总代价 ${fmtCost(plan.totalCost)}`}
          {plan && ` · ${plan.issueCount ? `${plan.issueCount} 个问题` : '没有发现明显问题'}`}
          {` · ${formatDuration(res.durationMs)}`}
        </span>
        <span style={{ flex: 1 }} />
        {canAnalyze && !res.analyze && (
          <button className="btn ghost" onClick={onAnalyze} title="EXPLAIN ANALYZE 会真正执行这条只读语句，得到实际行数和耗时">
            <FlaskConical size={13} /> 带 ANALYZE 执行
          </button>
        )}
        <button className="btn ai" onClick={() => plan && onDiagnose(plan)} disabled={!plan} title="把 SQL、计划摘要和问题标记发给 AI 面板">
          <Sparkles size={13} /> AI 诊断
        </button>
      </div>
      {parsed && !parsed.ok && <div className="plan-note">无法解析执行计划，已显示原始输出：{parsed.error}</div>}
      {showRaw ? (
        <pre className="plan-raw mono">{rawText}</pre>
      ) : (
        plan && (
          <div className="plan-body">
            <div className="plan-tree">
              <TreeNode node={plan.root} selected={selected} onSelect={setSelected} />
            </div>
            {node && <NodeDetail node={node} />}
          </div>
        )
      )}
    </div>
  )
}
