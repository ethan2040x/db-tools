# 开发进度

## 当前快照

E02 全部 12 张卡已结束：8 张已完成，4 张有遗留（E02-02、E02-08、E02-10、E02-11），没有阻塞或失败。遗留项见各卡开发日志。

- **E02-12 Agent 的模型与推理强度选择** · 状态：已完成 · 档位：轻量流程 · 一轮实现 · 改动：agent 模型下拉 + 自定义、按 agent 保存推理强度（空值不传参）、Antigravity 经 ACP 设置强度并用实际返回的模型列表；并处理了 E02-09 的评审遗留 · 验证：typecheck / vitest 516 通过 1 既有跳过 / build / `e2e/smoke-agent-settings.mjs` 全过 · 评审：APPROVE · 已提交：见 git log `feat(E02-12)` · 日志：`docs/development/log/E02-12-agent-model-effort.md`

- **E02-11 结构对比与同步** · 状态：有遗留（DONE_WITH_CONCERNS）· 档位：轻量流程 · 四轮实现（超上限后主控裁定继续做最后一处小修）· 改动：`schema-diff.ts` / `schema-sync.ts`（规范化、差异、同步脚本）、`schemaLoad`、结构对比标签页、三个驱动的 `describeTable` 补元数据；并修了 `checkReadonlySql` 的两处存量缺口（PostgreSQL 的 `\r` 行结束、MySQL `--` 后的 Unicode 空白）· 验证：typecheck / vitest 499 通过 1 既有跳过 / build / `e2e/smoke-schema-diff.mjs` 全过 · 评审：三次评审的问题均已修，收尾修复未再评审 · 遗留见日志 · 已提交：见 git log `feat(E02-11)` · 日志：`docs/development/log/E02-11-schema-diff.md` · 下一张：E02-12

- **E02-10 Redis Cluster / Sentinel** · 状态：有遗留（DONE_WITH_CONCERNS）· 档位：完整流程 · 两轮实现 · 改动：`src/main/db/redis-topology.ts` 适配层（单机 / Cluster / Sentinel）、合并游标的跨节点 SCAN、地址映射、哨兵密码加密保存、连接对话框的部署模式、docker-compose 两个测试 profile · 验证：typecheck / vitest 429 通过 1 既有跳过 / build / `e2e/smoke-redis-cluster.mjs` 与 `smoke-redis.mjs` 全过 · 评审：复审 APPROVE · 遗留见日志 · 已提交：见 git log `feat(E02-10)` · 日志：`docs/development/log/E02-10-redis-cluster.md` · 下一张：E02-11

- **E02-09 AI 生成测试数据** · 状态：已完成 · 档位：轻量流程 · 一轮实现 · 改动：右键表生成测试数据（`ai:inline` 新分支、外键键值与样例经只读路径取、本地校验、对话框）；并处理了 E02-08 的评审遗留 · 验证：typecheck / vitest 398 通过 1 既有跳过 / build / `e2e/smoke-testdata.mjs` 全过 · 评审：APPROVE，LOW 并入 E02-12 · 已提交：见 git log `feat(E02-09)` · 日志：`docs/development/log/E02-09-test-data.md` · 下一张：E02-10

- **E02-08 数据导入（CSV / JSON，AI 列映射）** · 状态：有遗留（DONE_WITH_CONCERNS）· 档位：完整流程，实现升档 · 三轮实现 · 改动：CSV / JSON 流式解析、`src/main/db/import.ts`（整体回滚 / 跳过出错行、分批、可取消含硬取消、准备阶段）、各驱动的写连接、导入向导、AI 映射与建表草稿 · 验证：typecheck / vitest 380 通过 1 既有跳过 / build / `e2e/smoke-import.mjs` 全过 · 评审：第三次 APPROVE · 遗留：Doris / SelectDB 未实测等，见日志 · 已提交：见 git log `feat(E02-08)` · 日志：`docs/development/log/E02-08-import.md` · 下一张：E02-09

- **E02-07 执行计划可视化 + AI 诊断** · 状态：已完成 · 档位：轻量流程 · 两轮实现 · 改动：`src/shared/explain.ts`（三种数据库的计划解析与问题标记）、`PlanView`、`query.explain` 接口、AI 诊断；顺带修了 `checkReadonlySql` 的两处误拒，并堵上 PostgreSQL `U&"…"` 标识符绕过 · 验证：typecheck / vitest 299 通过 1 既有跳过 / build / `e2e/smoke-explain.mjs` 全过 · 评审：APPROVE · 已提交：见 git log `feat(E02-07)` · 日志：`docs/development/log/E02-07-explain.md` · 下一张：E02-08

- **E02-06 查询结果一键出图** · 状态：已完成 · 档位：轻量流程 · 两轮实现 · 改动：`src/shared/chart.ts` 推断与刻度、`ResultChart`（折线 / 柱状 / 饼图）、查询页与 AI 卡片的表格 / 图表切换、导出 PNG 与复制；并处理了 E02-04 / E02-05 的评审遗留 · 验证：typecheck / vitest 249 通过 1 既有跳过 / build / `e2e/smoke-charts.mjs` 全过 · 评审：APPROVE · 已提交：见 git log `feat(E02-06)` · 日志：`docs/development/log/E02-06-charts.md` · 下一张：E02-07

- **E02-05 对话记录搜索与导出 Markdown** · 状态：已完成 · 档位：轻量流程 · 一轮实现 · 改动：主进程全文搜索、重命名（手动标题不被覆盖）、导出 Markdown、设置里清空全部记录 · 验证：typecheck / vitest 214 通过 1 既有跳过 / build / `e2e/smoke-history.mjs` 全过 · 评审：APPROVE，LOW 并入 E02-06 · 已提交：见 git log `feat(E02-05)` · 日志：`docs/development/log/E02-05-history-search-export.md` · 下一张：E02-06

- **E02-04 SQL 收藏夹** · 状态：已完成 · 档位：轻量流程 · 一轮实现 · 改动：`snippets.json` 存储与校验、查询页「历史 / 收藏」面板、收藏按钮、历史加入收藏 · 验证：typecheck / vitest 205 通过 1 既有跳过 / build / `e2e/smoke-snippets.mjs` 全过 · 评审：APPROVE，4 个 LOW 并入 E02-06 · 已提交：见 git log `feat(E02-04)` · 日志：`docs/development/log/E02-04-snippets.md` · 下一张：E02-05

- **E02-03 表和字段的业务备注** · 状态：已完成 · 档位：轻量流程 · 两轮实现 · 改动：`annotations.json` 存储、表结构页编辑、备注随结构发给模型并纳入 schemaKey、describe_table 带备注、「AI 生成备注」草稿 · 验证：typecheck / vitest 191 通过 1 既有跳过 / build / `e2e/smoke-annotations.mjs` 全过 · 评审：APPROVE，4 个 MEDIUM 与 LOW 均已修 · 已提交：见 git log `feat(E02-03)` · 日志：`docs/development/log/E02-03-annotations.md` · 下一张：E02-04

- **E02-02 SSH 隧道** · 状态：有遗留（DONE_WITH_CONCERNS）· 档位：完整流程，实现升档 · 两轮实现 · 改动：新增 `src/main/db/tunnel.ts` 与依赖 ssh2；`ConnectionManager.ready()`；主机指纹首次信任、变化拒绝；连接对话框 SSH 分组 · 验证：typecheck / vitest 170 通过 1 既有跳过 / build / `e2e/smoke-ssh.mjs` 全过 · 评审：APPROVE，MEDIUM 与 LOW 均已修 · 遗留：未实际运行 `npm run dist` · 已提交：af310a9 · 日志：`docs/development/log/E02-02-ssh-tunnel.md` · 下一张：E02-03

- **E02-01 生产连接保护** · 状态：已完成 · 档位：完整流程，实现升档 · 三轮实现（首轮发现并修复既有只读检查的绕过；评审又实测出 PostgreSQL 两层保护可被一条语句绕过、表数据筛选框是漏掉的写入口、MySQL 可执行注释，均已修复）· 验证：typecheck / vitest 142 通过 1 既有跳过 / build / `e2e/smoke-safety.mjs` 全过 · 评审：APPROVE，遗留 2 个代码级 LOW 并入 E02-07 · 已提交：5701b82 · 日志：`docs/development/log/E02-01-connection-safety.md` · 下一张：E02-02

## 历史

- 2026-12-10 E01（v1 基础功能，见 `task/v1.md`）与「AI 对话记录保存在本机」已完成，未走任务卡流程。
