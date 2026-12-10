import { describe, expect, it } from 'vitest'
import { checkReadonlySql, findDangerousStatements, firstKeyword, splitStatements, statementAt, stripCodeFence } from '@shared/sql'
import { effectiveDbType } from '@shared/types'

describe('effectiveDbType', () => {
  it('MySQL 类型的连接按版本文本识别出 Doris / SelectDB，其余保持原类型', () => {
    expect(effectiveDbType('mysql', 'SelectDB 4.0.4.5')).toBe('selectdb')
    expect(effectiveDbType('mysql', 'Doris 4.1.5')).toBe('doris')
    expect(effectiveDbType('mysql', 'MySQL 8.4.3')).toBe('mysql')
    expect(effectiveDbType('mysql')).toBe('mysql')
    expect(effectiveDbType('postgres', 'Doris 4.1.5')).toBe('postgres')
  })
})

describe('splitStatements', () => {
  it('按分号切分并忽略字符串和注释里的分号', () => {
    const sql = `SELECT 'a;b' AS x; -- 注释; 不切分
SELECT "c;d" /* 块注释 ; */ FROM t;
SELECT \`e;f\` FROM t2`
    const stmts = splitStatements(sql, 'mysql').map((s) => s.sql)
    expect(stmts).toHaveLength(3)
    expect(stmts[0]).toBe("SELECT 'a;b' AS x")
    expect(stmts[2]).toBe('SELECT `e;f` FROM t2')
  })

  it('处理 MySQL 的反斜杠转义与 # 注释', () => {
    const stmts = splitStatements("SELECT 'it\\'s;ok'; # 注释;\nSELECT 2", 'mysql').map((s) => s.sql)
    expect(stmts).toEqual(["SELECT 'it\\'s;ok'", '# 注释;\nSELECT 2'])
  })

  it('PostgreSQL 的 $$ 引用块不被切开', () => {
    const sql = `CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;
SELECT f();`
    const stmts = splitStatements(sql, 'postgres')
    expect(stmts).toHaveLength(2)
    expect(stmts[0].sql).toContain('RETURN 1; END;')
    // PostgreSQL 中 # 不是注释
    expect(splitStatements('SELECT 1 # 2; SELECT 3', 'postgres')).toHaveLength(2)
  })

  it('支持 MySQL DELIMITER 指令', () => {
    const sql = `DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$
DELIMITER ;
CALL p();`
    const stmts = splitStatements(sql, 'mysql').map((s) => s.sql)
    expect(stmts).toEqual(['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END', 'CALL p()'])
  })

  it('列名叫 delimiter 时不误判为指令', () => {
    const stmts = splitStatements('SELECT\ndelimiter FROM t;', 'mysql')
    expect(stmts.map((s) => s.sql)).toEqual(['SELECT\ndelimiter FROM t'])
  })

  it('只有注释的片段不算语句', () => {
    expect(splitStatements('-- hello\n/* x */ ;  ', 'sqlite')).toHaveLength(0)
  })
})

describe('checkReadonlySql', () => {
  it('允许只读语句', () => {
    for (const sql of ['SELECT * FROM users LIMIT 10', '  -- 说明\n with t as (select 1) select * from t', 'EXPLAIN SELECT 1', 'SHOW TABLES', '(SELECT 1) UNION (SELECT 2)']) {
      expect(checkReadonlySql(sql, 'mysql').ok, sql).toBe(true)
    }
  })

  it('拒绝写操作、多语句和副作用', () => {
    const bad = [
      'DELETE FROM users',
      'update users set a=1',
      'DROP TABLE users',
      'SELECT 1; DROP TABLE users',
      "SELECT * FROM users INTO OUTFILE '/tmp/x'",
      'SELECT pg_terminate_backend(123)',
      'SELECT SLEEP(10)',
      'SELECT * FROM users FOR UPDATE',
      'SET GLOBAL read_only = 0',
      'CALL do_something()'
    ]
    for (const sql of bad) expect(checkReadonlySql(sql, 'mysql').ok, sql).toBe(false)
    expect(checkReadonlySql('SELECT * INTO new_table FROM users', 'postgres').ok).toBe(false)
  })

  it('字符串里的危险词不误判', () => {
    expect(checkReadonlySql("SELECT 'sleep(1) for update' AS note", 'mysql').ok).toBe(true)
  })

  it('带引号的标识符：名字像关键字时不误拒，像函数调用时仍然拒绝', () => {
    // 正：引号里的 for update / into outfile / lock in share mode 只是名字
    expect(checkReadonlySql('SELECT 1 AS "for update"', 'postgres')).toEqual({ ok: true })
    expect(checkReadonlySql('SELECT `into outfile` FROM t', 'mysql')).toEqual({ ok: true })
    expect(checkReadonlySql('SELECT name AS [for share] FROM t', 'sqlite')).toEqual({ ok: true })
    expect(checkReadonlySql('SELECT "lock in share mode" FROM t', 'postgres')).toEqual({ ok: true })
    // 反：带引号的函数名（括号前可有空白、注释）、真正的锁定读和写文件仍被拒
    for (const [d, sql] of [
      ['postgres', 'SELECT "pg_sleep" (1)'],
      ['postgres', 'SELECT "pg_catalog"."pg_sleep"/* x */(1)'],
      ['mysql', 'SELECT `sleep`\n(1)'],
      ['postgres', 'SELECT "a" FROM t FOR UPDATE'],
      ['mysql', "SELECT `a` FROM t INTO OUTFILE '/tmp/x'"]
    ] as const) {
      expect(checkReadonlySql(sql, d).ok, `${d}: ${sql}`).toBe(false)
    }
  })

  it('PostgreSQL 的 Unicode 标识符 U&"…" 一律拒绝，Unicode 字符串 U&\'…\' 照常放行', () => {
    for (const sql of [
      `SELECT U&"pg_advisory_lock" UESCAPE '!' (424242)`,
      'SELECT U&"\\0070g_sleep"(1)',
      'SELECT u&"pg_sleep"(1)',
      'SELECT 1 AS U&"x"',
      'EXPLAIN ANALYZE SELECT U&"\\0070g_sleep"(1)'
    ]) {
      const r = checkReadonlySql(sql, 'postgres')
      expect(r.ok, sql).toBe(false)
      expect(r.reason, sql).toMatch(/Unicode 标识符/)
    }
    for (const sql of [
      "SELECT U&'d\\0061t\\+000061' AS s",
      "SELECT U&'d!0061t!+000061' UESCAPE '!' AS s, 1 AS n",
      "SELECT U&'a''; DELETE FROM t; --' AS s",
      'SELECT "U&x" FROM t',
      'SELECT xu&"y" FROM t'
    ]) {
      expect(checkReadonlySql(sql, 'postgres'), sql).toEqual({ ok: true })
    }
    // UESCAPE 子句不会让后面的内容错位：后面的写操作仍被看到
    expect(checkReadonlySql("SELECT U&'x!0041' UESCAPE '!'; DELETE FROM t", 'postgres').ok).toBe(false)
    // MySQL 里 "…" 是字符串，不受影响
    expect(checkReadonlySql('SELECT U&"x"', 'mysql').ok).toBe(true)
  })

  it('MariaDB 可执行注释不区分大小写', () => {
    expect(checkReadonlySql("SELECT 1 /*m! INTO OUTFILE '/tmp/x' */", 'mysql').ok).toBe(false)
    expect(checkReadonlySql("SELECT 1 /*M!100000 , SLEEP(1) */", 'mysql').ok).toBe(false)
    // 普通块注释和优化器提示不受影响
    expect(checkReadonlySql('SELECT 1 /* m! 普通注释 */', 'mysql')).toEqual({ ok: true })
  })
})

describe('findDangerousStatements', () => {
  it('标出 DROP / TRUNCATE / 无 WHERE 的 UPDATE、DELETE', () => {
    const w = findDangerousStatements(
      `UPDATE users SET level = 1 WHERE id = 3;
DELETE FROM orders;
UPDATE users SET level = 2;
DROP TABLE tmp;
TRUNCATE logs;
DELETE FROM t WHERE note = 'where';`,
      'mysql'
    )
    expect(w.map((x) => x.reason)).toEqual([
      '没有 WHERE 条件，将删除整张表的数据',
      '没有 WHERE 条件，将更新整张表的数据',
      '删除数据库对象（DROP）',
      '清空表数据（TRUNCATE）'
    ])
  })

  it('字符串里的 where 不算 WHERE 条件', () => {
    expect(findDangerousStatements("UPDATE t SET note = 'where'", 'postgres')).toHaveLength(1)
  })
})

describe('其他工具函数', () => {
  it('statementAt 找到光标所在语句', () => {
    const text = 'SELECT 1;\nSELECT 2;\nSELECT 3;'
    expect(statementAt(text, text.indexOf('2'), 'mysql')?.sql).toBe('SELECT 2')
    expect(statementAt(text, text.length, 'mysql')?.sql).toBe('SELECT 3')
  })

  it('firstKeyword 跳过注释和括号', () => {
    expect(firstKeyword('/* x */ -- y\n ( select 1)', 'mysql')).toBe('SELECT')
  })

  it('stripCodeFence 去掉 markdown 围栏', () => {
    expect(stripCodeFence('```sql\nSELECT 1;\n```')).toBe('SELECT 1;')
    expect(stripCodeFence('SELECT 1;')).toBe('SELECT 1;')
  })
})

describe('行注释在哪里结束（与各数据库的词法一致）', () => {
  it('PostgreSQL 把单独的 \\r 也当作行结束：之后的内容不能被当成注释看漏', () => {
    expect(checkReadonlySql('SELECT 1 --\r, pg_sleep(1)', 'postgres').ok).toBe(false)
    expect(checkReadonlySql("SELECT --\rset_config('default_transaction_read_only','off',false)", 'postgres').ok).toBe(false)
    expect(splitStatements('SELECT 1 --\r; SELECT 2', 'postgres').map((s) => s.sql)).toEqual(['SELECT 1 --', 'SELECT 2'])
    // 正常的注释不受影响
    expect(checkReadonlySql('SELECT 1 -- 注释\r\n', 'postgres').ok).toBe(true)
    expect(checkReadonlySql('-- a\rSELECT 1', 'postgres').ok).toBe(true)
  })

  it('MySQL 和 SQLite 只认 \\n（实测），\\r 不结束注释', () => {
    expect(splitStatements('SELECT 1 --\r; SELECT 2', 'mysql').map((s) => s.sql)).toEqual(['SELECT 1 --\r; SELECT 2'])
    expect(splitStatements('SELECT 1 --\r; SELECT 2', 'sqlite').map((s) => s.sql)).toEqual(['SELECT 1 --\r; SELECT 2'])
  })
})

describe('MySQL 的 -- 只在后面紧跟 ASCII 空白或控制字符时才是注释', () => {
  it('U+2028、NBSP、U+3000、U+FEFF 紧跟 -- 时不是注释，后面的函数调用会被认出来', () => {
    for (const ch of ['\u2028', '\u00a0', '\u3000', '\ufeff']) {
      const sql = `SELECT 1 --${ch}, sleep(1) AS s FROM (SELECT 1 AS \`${ch}\`) t`
      expect(checkReadonlySql(sql, 'mysql').ok, JSON.stringify(ch)).toBe(false)
    }
  })

  it('正常的注释照常当注释', () => {
    expect(checkReadonlySql('SELECT 1 -- sleep(1)', 'mysql').ok).toBe(true)
    expect(checkReadonlySql('SELECT 1 --\tsleep(1)', 'mysql').ok).toBe(true)
    expect(checkReadonlySql('SELECT 1 --', 'mysql').ok).toBe(true)
    expect(checkReadonlySql('SELECT 1 --\nFROM dual', 'mysql').ok).toBe(true)
    // -- 后面直接跟字符不是注释（MySQL 的老规则），这里一直如此
    expect(checkReadonlySql('SELECT 1 --1', 'mysql').ok).toBe(true)
  })

  it('只含空白的片段丢掉（不多切出语句）；有内容的语句前面的 Unicode 空白（BOM 除外）不跳过', () => {
    for (const ws of ['\u3000', '\u00a0', '\ufeff']) {
      expect(splitStatements(`SELECT 1;${ws}`, 'mysql'), JSON.stringify(ws)).toHaveLength(1)
      expect(checkReadonlySql(`SELECT 1;${ws}`, 'mysql').ok, JSON.stringify(ws)).toBe(true)
    }
    for (const d of ['mysql', 'postgres', 'sqlite'] as const) {
      const [st] = splitStatements('\u3000DELETE FROM t', d)
      expect(st.sql).toBe('\u3000DELETE FROM t')
      expect(firstKeyword(st.sql, d)).toBe('')
      expect(checkReadonlySql('\u3000DELETE FROM t', d).ok).toBe(false)
    }
    expect(firstKeyword('\u00a0SELECT 1', 'mysql')).toBe('')
    expect(firstKeyword(' \t\nSELECT 1', 'mysql')).toBe('SELECT')
  })

  it('语句首尾的 BOM 当空白去掉：首关键字照常认出，执行的文本不含 BOM', () => {
    for (const d of ['mysql', 'postgres', 'sqlite'] as const) {
      for (const sql of ['\ufeffSELECT 1', '\ufeff\ufeff SELECT 1', ' \ufeff\nSELECT 1\ufeff', '(\ufeffSELECT 1)']) {
        expect(firstKeyword(sql, d), `${d} ${JSON.stringify(sql)}`).toBe('SELECT')
        expect(checkReadonlySql(sql, d).ok, `${d} ${JSON.stringify(sql)}`).toBe(true)
        const [st] = splitStatements(sql, d)
        expect(st.sql.startsWith('\ufeff') || st.sql.endsWith('\ufeff'), `${d} ${JSON.stringify(sql)}`).toBe(false)
      }
    }
  })

  it('DELETE / UPDATE 是否带 WHERE 按数据库的标识符规则判断', () => {
    expect(findDangerousStatements('DELETE FROM éwhere', 'mysql').map((w) => w.reason)).toEqual(['没有 WHERE 条件，将删除整张表的数据'])
    expect(findDangerousStatements('UPDATE t SET a = 1 WHERE$', 'postgres')).toHaveLength(1)
    expect(findDangerousStatements('DELETE FROM t WHERE id = 1', 'mysql')).toEqual([])
    expect(findDangerousStatements('DELETE FROM t\nWHERE(id = 1)', 'postgres')).toEqual([])
  })
})

/** SQLite 把 BOM 当空白：这些写法都会真的执行 DELETE / DROP（safety.test.ts 里在 SQLite 上实测） */
const SQLITE_BOM_WRITES = [
  'SELECT 1;\n\ufeffDELETE FROM t',
  '/* c */\ufeffDELETE FROM t',
  '-- c\n\ufeffDELETE FROM t',
  '\ufeff\ufeffDELETE FROM t',
  ' \ufeffDELETE FROM t',
  '\ufeffDROP TABLE t'
]

describe('以 BOM 开头的写语句', () => {
  it('sqlite 方言下 findDangerousStatements 都给出提示，只读检查都拒绝', () => {
    for (const sql of SQLITE_BOM_WRITES) {
      expect(findDangerousStatements(sql, 'sqlite'), JSON.stringify(sql)).toHaveLength(1)
      expect(checkReadonlySql(sql, 'sqlite').ok, JSON.stringify(sql)).toBe(false)
    }
  })
})
