import { describe, expect, it } from 'vitest'
import { checkReadonlyEs, esEndpoint, esRequestAt, findDangerousEs, formatEsConsole, splitEsRequests } from '@shared/es'
import { tabulate } from '../src/main/db/elasticsearch'

const CONSOLE = `# 查询已支付订单
GET /orders/_search
{
  "query": { "term": { "status": "paid" } },
  "size": 5
}

GET /_cat/indices?v

SELECT status, COUNT(*) FROM orders GROUP BY status;
SHOW TABLES

POST /_bulk
{"index":{"_index":"t","_id":"1"}}
{"a":1}
{"delete":{"_index":"t","_id":"2"}}
DELETE /old_index`

describe('splitEsRequests', () => {
  it('切分控制台请求、NDJSON 请求体和 ES SQL', () => {
    const reqs = splitEsRequests(CONSOLE)
    expect(reqs.map((r) => (r.kind === 'http' ? `${r.method} ${r.path}` : `SQL ${r.sql}`))).toEqual([
      'GET /orders/_search',
      'GET /_cat/indices?v',
      'SQL SELECT status, COUNT(*) FROM orders GROUP BY status',
      'SQL SHOW TABLES',
      'POST /_bulk',
      'DELETE /old_index'
    ])
    const search = reqs[0]
    expect(search.kind === 'http' && JSON.parse(search.body!).size).toBe(5)
    const bulk = reqs[4]
    expect(bulk.kind === 'http' && bulk.body!.split('\n')).toHaveLength(3)
    expect(reqs[1].kind === 'http' && reqs[1].body).toBeUndefined()
  })

  it('请求体里的大括号嵌套和字符串中的括号', () => {
    const [r] = splitEsRequests('POST /x/_search\n{\n  "query": {"match": {"title": "a } b {"}}\n}\nSELECT 1')
    expect(r.kind === 'http' && JSON.parse(r.body!).query.match.title).toBe('a } b {')
  })

  it('esRequestAt 找到光标所在请求', () => {
    const at = esRequestAt(CONSOLE, CONSOLE.indexOf('"size"'))
    expect(at?.kind === 'http' && at.path).toBe('/orders/_search')
    expect(esRequestAt(CONSOLE, CONSOLE.indexOf('SHOW'))?.text).toBe('SHOW TABLES')
  })

  it('esEndpoint 提取 API 名', () => {
    expect(esEndpoint('/orders/_search?size=1')).toBe('_search')
    expect(esEndpoint('/_cat/indices')).toBe('_cat')
    expect(esEndpoint('/_sql/translate')).toBe('_sql/translate')
    expect(esEndpoint('/orders')).toBe('')
  })
})

describe('checkReadonlyEs', () => {
  it('允许只读请求', () => {
    for (const q of [
      'GET /orders/_search\n{"query":{"match_all":{}}}',
      'POST /orders/_search\n{"size":0,"aggs":{"s":{"terms":{"field":"status"}}}}',
      'POST /orders/_count',
      'GET /_cat/indices?v',
      'GET /orders/_mapping',
      'SELECT * FROM orders LIMIT 5',
      'POST /_sql?format=json\n{"query":"SELECT status FROM orders"}'
    ]) {
      expect(checkReadonlyEs(q).ok, q).toBe(true)
    }
  })

  it('拒绝写请求与多请求', () => {
    for (const q of [
      'DELETE /orders',
      'PUT /orders/_doc/1\n{"a":1}',
      'POST /orders/_doc\n{"a":1}',
      'POST /orders/_update/1\n{"doc":{"a":1}}',
      'POST /orders/_delete_by_query\n{"query":{"match_all":{}}}',
      'POST /_bulk\n{"delete":{"_index":"orders","_id":"1"}}',
      'POST /_sql\n{"query":"DELETE FROM orders"}',
      'GET /orders/_search\nGET /products/_search'
    ]) {
      expect(checkReadonlyEs(q).ok, q).toBe(false)
    }
  })
})

describe('findDangerousEs 与 formatEsConsole', () => {
  it('标出删除类请求', () => {
    expect(findDangerousEs(CONSOLE).map((w) => w.reason)).toEqual(['批量请求中包含删除操作', '删除整个索引（DELETE）'])
    expect(findDangerousEs('POST /orders/_delete_by_query\n{}')[0].reason).toBe('按条件批量删除文档')
    expect(findDangerousEs('GET /orders/_search')).toHaveLength(0)
  })

  it('格式化 JSON 请求体，NDJSON 每行一个对象', () => {
    const out = formatEsConsole('GET /a/_search\n{"query":{"match_all":{}},"size":1}\nPOST /_bulk\n{ "index" : {} }\n{ "x" : 1 }')
    expect(out).toBe('GET /a/_search\n{\n  "query": {\n    "match_all": {}\n  },\n  "size": 1\n}\n\nPOST /_bulk\n{"index":{}}\n{"x":1}')
  })
})

describe('tabulate：把 ES 响应转成表格', () => {
  it('ES SQL 响应', () => {
    const rs = tabulate({ columns: [{ name: 'status', type: 'keyword' }, { name: 'n', type: 'long' }], rows: [['paid', 3]] }, '_sql', 100)
    expect(rs.columns).toEqual([{ name: 'status', type: 'keyword' }, { name: 'n', type: 'long' }])
    expect(rs.rows).toEqual([['paid', 3]])
  })

  it('命中结果展开 _source（嵌套对象用点号，数组转 JSON）', () => {
    const rs = tabulate({ hits: { total: { value: 1 }, hits: [{ _index: 'o', _id: '1', _score: 1, _source: { a: 1, u: { city: '北京' }, tags: ['x', 'y'] } }] } }, '_search', 100)
    expect(rs.columns.map((c) => c.name)).toEqual(['_index', '_id', '_score', 'a', 'u.city', 'tags'])
    expect(rs.rows[0]).toEqual(['o', '1', 1, 1, '北京', '["x","y"]'])
    expect(rs.raw).toContain('"hits"')
  })

  it('分桶聚合带子指标', () => {
    const rs = tabulate(
      {
        hits: { total: { value: 10 }, hits: [] },
        aggregations: {
          by_status: { buckets: [{ key: 'paid', doc_count: 6, total: { value: 120.5 } }, { key: 'pending', doc_count: 4, total: { value: 30 } }] }
        }
      },
      '_search',
      100
    )
    expect(rs.columns.map((c) => c.name)).toEqual(['by_status', 'doc_count', 'total'])
    expect(rs.rows).toEqual([
      ['paid', 6, 120.5],
      ['pending', 4, 30]
    ])
  })

  it('指标聚合、_count、_cat 和普通对象', () => {
    expect(tabulate({ hits: { hits: [] }, aggregations: { avg_amount: { value: 12.3 }, max_amount: { value: 99 } } }, '_search', 10).rows).toEqual([[12.3, 99]])
    expect(tabulate({ count: 42 }, '_count', 10).rows).toEqual([[42]])
    expect(tabulate([{ index: 'a', health: 'green' }], '_cat', 10).columns.map((c) => c.name)).toEqual(['index', 'health'])
    expect(tabulate({ acknowledged: true, index: 'x' }, '', 10).rows).toEqual([
      ['acknowledged', true],
      ['index', 'x']
    ])
  })
})
