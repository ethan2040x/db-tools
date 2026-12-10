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
