# 开发进度

## 当前快照

- **E02-02 SSH 隧道** · 状态：有遗留（DONE_WITH_CONCERNS）· 档位：完整流程，实现升档 · 两轮实现 · 改动：新增 `src/main/db/tunnel.ts` 与依赖 ssh2；`ConnectionManager.ready()`；主机指纹首次信任、变化拒绝；连接对话框 SSH 分组 · 验证：typecheck / vitest 170 通过 1 既有跳过 / build / `e2e/smoke-ssh.mjs` 全过 · 评审：APPROVE，MEDIUM 与 LOW 均已修 · 遗留：未实际运行 `npm run dist` · 已提交：见下一条记录 · 日志：`docs/development/log/E02-02-ssh-tunnel.md` · 下一张：E02-03

- **E02-01 生产连接保护** · 状态：已完成 · 档位：完整流程，实现升档 · 三轮实现（首轮发现并修复既有只读检查的绕过；评审又实测出 PostgreSQL 两层保护可被一条语句绕过、表数据筛选框是漏掉的写入口、MySQL 可执行注释，均已修复）· 验证：typecheck / vitest 142 通过 1 既有跳过 / build / `e2e/smoke-safety.mjs` 全过 · 评审：APPROVE，遗留 2 个代码级 LOW 并入 E02-07 · 已提交：5701b82 · 日志：`docs/development/log/E02-01-connection-safety.md` · 下一张：E02-02

## 历史

- 2026-12-10 E01（v1 基础功能，见 `task/v1.md`）与「AI 对话记录保存在本机」已完成，未走任务卡流程。
