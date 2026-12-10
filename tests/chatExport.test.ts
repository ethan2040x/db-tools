import { describe, expect, it } from 'vitest'
import { closeOpenFence, conversationToMarkdown, escapeCell, fenced, markdownFileName } from '../src/shared/chatExport'
import type { ChatMessage } from '@shared/types'

const messages: ChatMessage[] = [
  { id: 'u1', role: 'user', text: '最近有哪些订单？', parts: [] },
  {
    id: 'a1',
    role: 'assistant',
    done: true,
    parts: [
      { type: 'thinking', text: '先查一下 orders 表' },
      {
        type: 'tool',
        toolUseId: 't1',
        name: 'run_readonly_query',
        input: { sql: 'SELECT id, note FROM orders', purpose: '查订单' },
        status: 'ok',
        summary: '2 行',
        resultSet: {
          columns: [{ name: 'id' }, { name: 'no|te' }],
          rows: [
            [1, 'a|b'],
            [2, '第一行\n第二行'],
            [3, null]
          ],
          truncated: false
        }
      },
      { type: 'text', text: '共有 3 笔订单。' }
    ]
  },
  { id: 'u2', role: 'user', text: '表结构呢', parts: [] },
  {
    id: 'a2',
    role: 'assistant',
    done: true,
    error: '已停止',
    parts: [{ type: 'tool', toolUseId: 't2', name: 'describe_table', input: { table: 'orders' }, status: 'error', summary: '表不存在' }]
  }
]

describe('对话导出 Markdown', () => {
  it('标题、时间、提问与回答分节，工具调用写成工具名 + SQL 代码块 + 结果摘要 + 表格', () => {
    const created = new Date(2026, 11, 10, 9, 5).getTime()
    const md = conversationToMarkdown({ title: '订单 查询', createdAt: created, updatedAt: created, messages })
    expect(md.startsWith('# 订单 查询\n\n- 开始时间：2026-12-10 09:05\n- 最后更新：2026-12-10 09:05')).toBe(true)
    expect(md).toContain('## 提问\n\n最近有哪些订单？')
    expect(md).toContain('## 回答')
    expect(md).toContain('#### 工具：执行只读查询（run_readonly_query）\n\n```sql\nSELECT id, note FROM orders\n```\n\n结果：成功 · 2 行')
    expect(md).toContain('| id | no\\|te |\n| --- | --- |\n| 1 | a\\|b |\n| 2 | 第一行<br>第二行 |\n| 3 | NULL |')
    expect(md).toContain('共有 3 笔订单。')
    // 非 SQL 工具写参数，失败写原因，回答出错写错误
    expect(md).toContain('#### 工具：查看表结构（describe_table）\n\n```json\n{\n  "table": "orders"\n}\n```\n\n结果：失败 · 表不存在')
    expect(md).toContain('> 错误：已停止')
    // 思考过程默认不导出
    expect(md).not.toContain('先查一下 orders 表')
    expect(conversationToMarkdown({ title: 't', messages }, { includeThinking: true })).toContain('先查一下 orders 表')
    // 顺序：提问在回答前
    expect(md.indexOf('最近有哪些订单？')).toBeLessThan(md.indexOf('共有 3 笔订单。'))
    expect(md.indexOf('共有 3 笔订单。')).toBeLessThan(md.indexOf('表结构呢'))
  })

  it('查询结果最多导出 50 行，超出或截断时注明', () => {
    const rows = Array.from({ length: 80 }, (_, i) => [i])
    const md = conversationToMarkdown({
      title: 't',
      messages: [
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { type: 'tool', toolUseId: 't', name: 'run_readonly_query', input: { sql: 'select 1' }, status: 'ok', resultSet: { columns: [{ name: 'n' }], rows, truncated: true } }
          ]
        }
      ]
    })
    expect(md).toContain('| 49 |')
    expect(md).not.toContain('| 50 |')
    expect(md).toContain('> 仅导出前 50 行，共 80 行；查询结果在执行时已被截断。')
  })

  it('单元格转义与代码块围栏', () => {
    expect(escapeCell('a|b\r\nc\\d')).toBe('a\\|b<br>c\\\\d')
    expect(escapeCell(null)).toBe('NULL')
    expect(escapeCell(true)).toBe('true')
    expect(fenced('select 1')).toBe('```\nselect 1\n```')
    expect(fenced('a ``` b', 'sql')).toBe('````sql\na ``` b\n````')
    expect(fenced('x `````')).toBe('``````\nx `````\n``````')
  })

  it('默认文件名去掉不允许的字符', () => {
    expect(markdownFileName('a/b:c*?"<>|\nd')).toBe('a_b_c______ d.md'.replace(' ', '_'))
    expect(markdownFileName('   ')).toBe('对话记录.md')
  })

  it('文件名去掉开头的点，截断不落在 emoji 代理对中间', () => {
    expect(markdownFileName('.env 怎么配')).toBe('env 怎么配.md')
    expect(markdownFileName('.. . 隐藏')).toBe('隐藏.md')
    expect(markdownFileName('...')).toBe('对话记录.md')
    // 59 个字符 + emoji：第 60 个字符是完整的 emoji，不会只留下半个代理对
    const name = markdownFileName('a'.repeat(59) + '😀😀')
    expect(name).toBe('a'.repeat(59) + '😀.md')
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it('用户提问里未闭合的代码围栏在导出时补上闭合', () => {
    expect(closeOpenFence('看下这段\n```sql\nselect 1')).toBe('看下这段\n```sql\nselect 1\n```')
    expect(closeOpenFence('````\n```\nx')).toBe('````\n```\nx\n````')
    expect(closeOpenFence('~~~\nx')).toBe('~~~\nx\n~~~')
    // 已闭合、行内反引号、不是围栏的写法都不动
    expect(closeOpenFence('```\nx\n```')).toBe('```\nx\n```')
    expect(closeOpenFence('用 ``` 包起来')).toBe('用 ``` 包起来')
    expect(closeOpenFence('```a`b\nx')).toBe('```a`b\nx')
    expect(closeOpenFence('```\nx\n```\n```py\ny')).toBe('```\nx\n```\n```py\ny\n```')
    const md = conversationToMarkdown({
      title: 't',
      messages: [
        { id: 'u', role: 'user', text: '```sql\nselect 1', parts: [] },
        { id: 'a', role: 'assistant', parts: [{ type: 'text', text: '好的' }], done: true }
      ]
    })
    expect(md).toContain('## 提问\n\n```sql\nselect 1\n```\n\n## 回答\n\n好的')
  })
})
