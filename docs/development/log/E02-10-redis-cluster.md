# E02-10 Redis Cluster / Sentinel

## 目标

Redis 连接支持 Cluster 和 Sentinel 部署；旧连接视为单机，行为不变。

## 关键决策

- 存储（只新增可选字段）：`redisMode`、`nodes`、`sentinels`、`masterName`、`natMap`（都是按行的字符串数组），以及哨兵密码的密文 `sentinelPasswordEnc`。
  - 哨兵密码沿用 E02-02 的做法：`SecretCodec` 加密，`toInfo` 只给 `hasSentinelPassword`，`resolveInput` 里 undefined 表示不修改、空串表示清除。
  - `resolveRedis` 只保留当前模式用得到的字段，换了模式后旧的哨兵密码不再留在本机；界面带回来的 `hasSentinelPassword` 不进存储；非 Redis 连接不带这些字段；单机模式不写 `redisMode`，旧数据保存前后一致。
- 驱动结构：新增 `src/main/db/redis-topology.ts` 的 `RedisTopology`，把“一个 Redis 客户端”的依赖收敛进去。`RedisDriver` 其余逻辑三种模式共用。
  - `connect(db)`：单机直连；Sentinel 用 ioredis 的 `sentinels` + `name` + `natMap` + `failoverDetector: true` + `sentinelRetryStrategy: () => null`（否则哨兵都连不上时会一直重试、connect 不返回）；Cluster 用 `Cluster` + `natMap` + `enableAutoPipelining` + `clusterRetryStrategy: () => null`。连接阶段的底层错误（`node error`、`sentinelError`、`error` 事件）记下来附在报错里。单机连接失败时仍抛原始错误对象（SSH 隧道按错误码判断连接类错误）。
  - `masters(c)`：Cluster 是全部主节点（按地址排序，顺序稳定），其他模式就是客户端本身。
  - `scan`：按节点依次扫完再换下一个，各主节点的键互不重叠，合并后不漏不重；上限按总数计，没扫完的节点或游标计为 truncated。`dbsize` 求和；`flushdb` 和按模式删除逐个主节点执行，Cluster 下逐个键 `UNLINK`（一条多键 UNLINK 跨槽会报 CROSSSLOT）。
  - `batch`：替代原来的 `pipeline().exec()`。Cluster 的 pipeline 要求所有键在同一组槽位上，所以改为并发发送单键命令，由自动 pipeline 按节点合并，返回值形状不变。
  - `atomic`（表格编辑的 MULTI）与查询里的多键命令、Lua 交给 ioredis 按槽位发送，跨槽错误翻译成中文。
  - `send`（查询编辑器和 AI 的命令）：Cluster 下带键的命令由 ioredis 路由；没有键的已知命令（用 ioredis 的 `Command.getKeys()` 判断）发到第一个主节点，结果第一列列名注明节点；不认识的命令（模块命令）若被 MOVED 则改由集群客户端路由；`SCAN` 用「节点序号-游标」的合并游标依次扫完所有主节点；`SELECT 0` 直接返回 OK，非 0 报“Cluster 只有 db0”；`MULTI/EXEC/DISCARD/WATCH/UNWATCH` 在查询编辑器里拒绝（逐行执行会落到不同节点）。
- 错误翻译放在 `src/shared/redis.ts` 的 `explainRedisError`（纯函数，可单测）：跨槽（CROSSSLOT 及 ioredis 的两种 pipeline 槽位报错）、Cluster 下 SELECT、Sentinel 下 READONLY、连接类错误（附“检查地址映射”，已填映射时措辞不同）、哨兵都连不上（带主节点名）。末尾都附“原始错误：…”，已翻译过的不重复翻译。驱动的公开方法经 `guard` 统一翻译，单机模式直接透传。
- Sentinel 主从切换：`failoverDetector` 收到 `+switch-master` 后断开客户端；驱动的 `client()` 和会话的 `conn()` 本来就在客户端不是 ready 时重建，所以下次使用会重新问哨兵。查询会话按自己记下的库号重建连接，`SELECT` 状态自动恢复；切换瞬间在途的命令报错并给出中文说明。遇到 `READONLY`（旧主已降为从）时同样丢掉旧连接。
- 只读：`checkReadonlyRedis` 对三种模式一致；新增 `CLUSTER` 的查看类子命令（INFO / NODES / SLOTS / SHARDS / MYID / KEYSLOT / COUNTKEYSINSLOT）进白名单，单机上服务端自行报错。`tabulateReply` 把 `CLUSTER INFO` 和 `INFO` 一样拆成表格。E02-01 的只读连接在 manager 层实现，对 Cluster / Sentinel 原样生效（用例覆盖）。
- SSH 隧道组合：`sshUnsupportedReason()`（`src/shared/types.ts`）；`ConnectionManager.test()`、`ready()`、`driver()` 在打开隧道之前就拒绝。对话框里 Cluster / Sentinel 模式下 SSH 复选框禁用并说明；已填的跳板机信息保留但保存为 `enabled: false`。
- 内存统计：现有驱动没有内存统计功能（只有键数量），所以没有可按节点汇总的内存项；`INFO memory` 这类无键命令按第 2 条规则发到一个主节点并注明节点。
- docker：两组服务各自共用第一个容器的网络命名空间（`network_mode: service:…`），节点之间用 127.0.0.1 互访、对外通告 127.0.0.1 + 宿主机上相同的端口，Docker Desktop 上宿主机可直连。端口全部绑定 127.0.0.1：Cluster 17001–17003 / 总线 27001–27003；Sentinel 主 17011、从 17012、哨兵 17021（启动前确认未被占用）。
  - Redis 8.12 要求集群总线在没开 tls-cluster 时显式设置 `cluster-bus-port-protected-mode no`，否则启动即退出；已加上（总线端口只绑定本机）。
  - 「需要地址映射」的验证：哨兵里另外登记一个主节点名 `natdemo`，地址故意写成 127.0.0.1:16999（宿主机上没有服务）。不填映射时测试连接报错并提示地址映射；用 `natMap` 把 `127.0.0.1:16999` 映射到真实主节点后能连上并读到数据。
  - `scripts/seed-samples.mjs` 未改：集成用例自己造 `e2e10:` 键并清理，不需要常驻种子数据。

- **修复轮（评审 CHANGES_REQUESTED：1 HIGH、1 MEDIUM、2 LOW，主控裁决，2026-12-10）**：
  - H1（Cluster 建连可能一直挂住）：
    - Cluster 改为 `enableReadyCheck: false`（就绪检查随机挑节点发命令，挑中不可达的永远不返回）。
    - 三种模式的建连统一加总超时 `CONNECT_TOTAL_MS`（连接超时 10 秒 + 2 秒，单机下原始的连接错误仍先报出）。超时后 `disconnect()` 这个客户端，抛出带 `connect ETIMEDOUT` 的错误，Cluster / Sentinel 下由 `explainRedisError` 加上“检查地址映射”的提示。
    - Cluster 建连后做可用性确认：按槽位表逐个主节点 PING（每个 5 秒超时），有节点不可达就在建连阶段报错。
    - 查询会话的 `cancel()` 在建连中也生效：`connect(db, signal)` 收到取消后放弃并关闭客户端；建连刚好完成时被取消也会关掉。`close()` 同样会中止进行中的建连。
    - `runReadonly` 的 30 秒超时把建连也包进去。
    - ioredis 刷新槽位表时用 `duplicate()` 另开的连接不在连接池里，`Cluster.disconnect()` 关不到它，节点不回应时要等 slotsRefreshTimeout 才关。新增 `trackRefreshers()`：包一层 ioredis 的内部方法 `getInfoFromNode` 记下这些连接，建连失败 / 取消和集群 `end` 时一起关掉。这个方法不存在时什么也不做，只是退回到等超时关闭。反向验证：去掉这一层后，“建连中取消后不留连接”的用例失败。
  - M1（一个主节点不可达时返回部分结果）：`masters()` 改为 async，以 `cluster.slots` 为准。要求 16384 个槽都有主节点；槽位表里的主节点不在连接池时，先刷新一次槽位表；再逐个 PING。任何一个不可达都报错，错误里列出节点地址和槽位区间，不返回部分结果、不做部分清空。scan / dbsize / flushdb / unlinkMatching / 无键命令 / 版本说明都经过它。带键命令仍由 ioredis 直接路由，不额外 PING。
  - L1：Cluster 下查询编辑器直接拒绝 `FLUSHDB` / `FLUSHALL`，报错里引导用对象树的「清空」（逐个主节点执行）。其他无键写命令（用 `checkReadonlyRedis` 判断）发到第一个主节点，结果第一列注明“只作用于节点 X”。`findDangerousRedis(text, { cluster })` 在 Cluster 下给这些命令的二次确认加上说明（`QueryTab.tsx` 按连接的部署模式传入）；带键的 RESTORE / MIGRATE 按键路由，不加说明。
  - L2：地址映射里同一个源地址出现两次时报“第 N 行：与第 M 行的源地址重复”；节点、哨兵列表里的重复项去重。

## 修改内容

- 新增：`src/main/db/redis-topology.ts`、`tests/redis-cluster.test.ts`（25 个用例）、`e2e/smoke-redis-cluster.mjs`。
- `src/shared/types.ts`：`RedisMode`、`REDIS_MODES`、`redisModeOf()`、`sshUnsupportedReason()`；`ConnectionInput` / `ConnectionInfo` 新增上述可选字段与 `hasSentinelPassword`。
- `src/shared/redis.ts`：地址 / 地址列表 / 地址映射解析、合并游标、`explainRedisError`、CLUSTER 只读子命令。
- `src/main/db/redis.ts`：客户端依赖改走 `RedisTopology`；公开方法经 `guard`；结果注明节点；会话的 SELECT / READONLY 处理。
- `src/main/store.ts`：哨兵密码密文、`resolveRedis`。
- `src/main/db/manager.ts`：`test()` / `ready()` / `driver()` 拒绝 Cluster / Sentinel + SSH。
- `src/renderer/src/components/ConnectionDialog.tsx`：部署模式、节点 / 哨兵 / 主节点名称 / 哨兵密码 / 地址映射输入、SSH 禁用说明、`HOST_HINT` 更新。
- `docker-compose.yml`：`redis-cluster`、`redis-sentinel` 两个 profile（默认不启动）及注释中的启动 / 清理命令。
- `README.md`：功能、支持矩阵、测试、已知限制。
- 未改 `package.json`，未新增依赖。

## 验证（命令与结果）

容器：

```
docker compose --profile redis-cluster up -d redis-cluster-1 redis-cluster-2 redis-cluster-3 redis-cluster-init
docker compose --profile redis-sentinel up -d redis-sentinel-master redis-sentinel-replica redis-sentinel
```

`redis-cluster-init` 输出 `[OK] All 16384 slots covered.` / `cluster ready`；`CLUSTER NODES` 三个主节点均为 `127.0.0.1:1700x@2700x`；哨兵 `get-master-addr-by-name mymaster` 为 `127.0.0.1 17011`，`natdemo` 为 `127.0.0.1 16999`。

- `npm run typecheck`：通过。
- `npx vitest run tests/redis-cluster.test.ts`（容器在线）：25 个用例全部通过，其中 Cluster 8 个、Sentinel 5 个集成用例实际执行：连接与版本（`…（Cluster，3 个主节点）` / `…（Sentinel：mymaster → 127.0.0.1:17011）`）、键分布在 3 个节点上的 SCAN 合并（分组、计数、分页拼接、筛选）、键数量为各节点之和、读写 hash 键、同槽重命名成功 / 跨槽重命名报中文提示、编辑器按键路由 / 无键命令注明节点 / 合并游标 SCAN 覆盖全部键且无重复 / 跨槽 MGET / SELECT 1 / MULTI、AI 只读查询与写命令被拒、只读连接、清空分组；Sentinel 的读写、只读、地址映射（natdemo）、主从切换（`SENTINEL FAILOVER` 后会话自动连到新主且仍在 db5，元数据客户端也换到新主）。连跑两次（中间主节点已从 17011 切到 17012 又切回）都通过；跑完后三个主节点上 `e2e10:*` 键数为 0。
- 容器停止后再跑：25 个通过（集成用例跳过）。
- `npx vitest run`：19 个文件通过、1 个跳过；423 个用例通过、1 个跳过（既有）。
- `npx electron-vite build`：成功。
- `node e2e/smoke-redis-cluster.mjs`：通过（设置 `REDIS_SHOTS=<目录>` 可保存截图，已人工查看对话框布局）。
- `node e2e/smoke-redis.mjs`（单机 16379）：通过；`node e2e/smoke-ssh.mjs`：通过。

清理（已执行，只动这两个 profile 的服务）：

```
docker compose --profile redis-cluster --profile redis-sentinel rm -s -f -v redis-cluster-1 redis-cluster-2 redis-cluster-3 redis-cluster-init redis-sentinel-master redis-sentinel-replica redis-sentinel
```

修复轮（测试容器由测试 Subagent 启动，本轮直接使用、未停止）：

- `npm run typecheck`：通过。
- `npx vitest run tests/redis-cluster.test.ts tests/redis.test.ts` 连跑两次：都是 42 个全部通过。新增 6 个用例：
  - 地址映射重复报错、列表去重；Cluster 下危险命令确认的说明；
  - “黑洞”节点（接受 TCP 但从不回应）：测试连接在总超时内报错且不留连接；查询会话建连中取消在 2 秒内返回“已取消”且不留连接；
  - 种子可达、把 17002 映射到 127.0.0.1:1：`manager.test()` 连续 10 次都在 13 秒内报错（实际是 ECONNREFUSED，很快），AI 只读查询同样报错并提示地址映射，之后各节点上 `ai-db-tools` 连接数不多于开始时；
  - 使用中一个主节点失联（先断开连接池里的 17002，再把它映射到不可达地址）：`listObjects`、计数、浏览、按分组清空、清空全部都报“主节点不可达”，键一个没删；
  - 查询编辑器拒绝 FLUSHDB / FLUSHALL，`SCRIPT FLUSH` 注明“只作用于节点 X”。
- `npx vitest run`：19 个文件通过、1 个跳过；429 个用例通过、1 个跳过（既有）。
- `npx electron-vite build`：成功；`node e2e/smoke-redis-cluster.mjs`、`node e2e/smoke-redis.mjs`：通过。
- 跑完后：Cluster 三个节点和 Sentinel 主从各库里 `e2e10:*` 键数都为 0（刚跑完时从节点 17012 还有几个，是复制滞后，稍后复查为 0）；各节点 `CLIENT LIST` 里没有 `ai-db-tools` 连接。

## 风险与遗留项

- Cluster 下表格里不能把键重命名到不同的槽（RENAME 跨槽，服务端拒绝），给出中文提示；没有用 DUMP/RESTORE 模拟。
- 查询编辑器里 Cluster 不支持逐行 MULTI / EXEC；无键命令只发到第一个主节点（如 `DBSIZE`），列名里注明了节点（写命令注明“只作用于节点 X”），FLUSHDB / FLUSHALL 直接拒绝。
- 遍历类和全集群操作每次都会先逐个主节点 PING 一次（3 个节点约几毫秒）；`trackRefreshers` 依赖 ioredis 的内部方法 `getInfoFromNode`，升级 ioredis 后要复查（失效时只是退回到等 slotsRefreshTimeout 关闭）。
- Cluster 的合并游标依赖拓扑稳定：翻页途中发生重新分片 / 故障转移时可能漏键或重复。
- Sentinel：不支持哨兵的 ACL 用户名；开启 TLS 时只对数据节点生效，哨兵按明文连接（`enableTLSForSentinelMode`）。主从切换瞬间在途的命令会失败一次（带说明），不自动重试，以免重复执行写命令。
- 连接对话框首帧可能显示上一次对话框的输入，随后由 effect 重置（既有行为，所有字段都如此），e2e 里等待 200ms 后再断言。
- docker 用例会执行一次 `SENTINEL FAILOVER`，测试后主节点可能在 17011 或 17012；用例从哨兵取主节点地址，不依赖固定端口。

## 测试与评审结果（主控补充）

- 流程：完整流程；两轮实现（首轮 + 一轮修复）。
- 测试：测试 Subagent 自己启动两组容器执行全部验收命令通过（vitest 423 通过，Cluster / Sentinel 集成用例实际执行，连跑三次稳定）。修复轮后主控复跑：typecheck 通过；vitest 429 通过、1 个既有跳过；build 成功；`smoke-redis-cluster`、`smoke-redis`、`smoke-safety`、`smoke-ssh` 通过。
- 评审：首次 CHANGES_REQUESTED（HIGH：有节点不可达时 Cluster 建连可能永远不返回；MEDIUM：主节点失联时返回部分结果、做部分清空；2 个 LOW），增量复审 APPROVE。复审对三类不可达地址 × 五条路径各并发 10 次共 150 次实测，无一挂住；失联时各操作都报错且 300 个键一个没删。`trackRefreshers` 包 ioredis 内部方法的做法评审判定可接受（ioredis 锁定 6.1.1）。
- 测试容器：验收结束后主控已停止并移除两组 profile 的全部容器。
- 遗留：`trackRefreshers` 依赖 ioredis 内部方法，升级 ioredis 时需复查；不在只读白名单里的读命令（如 `CONFIG GET`）在 Cluster 下也会被标成「只作用于节点 X」；合并 SCAN 翻页途中发生重新分片或故障转移可能漏键或重复；Cluster 主节点真实宕机与服务端故障转移未测（测试集群没有从节点）；Cluster 查询会话里 `FLUSHDB` 被拒只有用例覆盖，评审未实测；哨兵的 ACL 用户名与哨兵连接的 TLS 未支持；没有内存统计的按节点汇总（现有驱动本来就没有内存统计）。
