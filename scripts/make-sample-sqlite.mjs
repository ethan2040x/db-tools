// 生成示例 SQLite 库：node scripts/make-sample-sqlite.mjs [输出路径]
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'

const out = resolve(process.argv[2] ?? 'sample.sqlite')
rmSync(out, { force: true })
const db = new DatabaseSync(out)
db.exec(`
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  city TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE notes (
  user_id INTEGER REFERENCES users(id),
  body TEXT,
  avatar BLOB
);
CREATE INDEX idx_notes_user ON notes(user_id);
CREATE VIEW v_city_users AS SELECT city, COUNT(*) AS n FROM users GROUP BY city;
`)
const insertUser = db.prepare('INSERT INTO users (name, email, city, created_at) VALUES (?, ?, ?, ?)')
const cities = ['北京', '上海', '广州', '深圳', '杭州']
for (let i = 1; i <= 120; i++) {
  insertUser.run(`用户${i}`, `user${i}@example.com`, cities[i % cities.length], `2026-0${1 + (i % 9)}-1${i % 9} 10:00:00`)
}
const insertNote = db.prepare('INSERT INTO notes (user_id, body, avatar) VALUES (?, ?, ?)')
for (let i = 1; i <= 30; i++) insertNote.run(i, `第 ${i} 条备注`, i % 3 === 0 ? new Uint8Array([0xde, 0xad, 0xbe, 0xef, i]) : null)
db.close()
console.log('已生成', out)
