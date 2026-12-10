# E02-10 Redis Cluster / Sentinel

## 目标

支持连接 Redis Cluster 和 Sentinel 部署。

## 范围

1. 连接新增 `redisMode?: 'standalone' | 'cluster' | 'sentinel'`（旧数据缺省为 standalone），以及：
   - cluster：`nodes`（多个 `host:port`，至少一个种子节点）；
   - sentinel：`sentinels`（多个 `host:port`）、`masterName`、可选的 sentinel 密码（加密保存）。
2. 驱动（`src/main/db/redis.ts`，ioredis 自带 Cluster 和 Sentinel 支持，不新增依赖）：
   - Cluster：只有 db0；`SCAN` 类的全库遍历要对每个主节点分别执行再合并；涉及多个键的命令按槽位处理或给出明确报错；键数量、内存等统计按节点汇总；
   - Sentinel：通过 sentinel 找到主节点后行为与单机一致；主从切换后自动重连。
   - 只读检查、AI 只读查询、表格内编辑在两种模式下都保持可用。
3. 连接对话框：Redis 类型下增加模式选择和对应的输入项；更新 `HOST_HINT` 里「暂不支持 Cluster 和 Sentinel」的说明。
4. SSH 隧道（E02-02）与这两种模式的组合：Cluster 的节点地址由服务端返回，隧道无法逐一改写——本卡里 Cluster + SSH 隧道明确不支持，在对话框里禁用并说明；Sentinel + SSH 隧道同理不支持。
5. `docker-compose.yml` 增加用于测试的最小 Cluster（3 主）和 Sentinel（1 主 1 从 1 哨兵）服务，放在单独的 profile 下，默认不启动；`scripts/seed-samples.mjs` 按需补种子数据。

## 验收

- vitest：新的集成用例在对应容器可用时运行、不可用时跳过（沿用现有驱动测试的做法）；至少覆盖：连接与版本、跨节点 SCAN 合并、读写一个 hash 键、只读检查、Cluster 下的统计汇总。不依赖容器的纯逻辑（节点地址解析、结果合并）有单元测试。
- 实际启动这两个 profile 的容器把集成用例跑通，结果写进开发日志；跑完后停止并移除这些容器。
- 单机模式的原有用例全部通过。
- 通用验收见 `README.md`。本卡为**完整流程**。
