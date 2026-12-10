# E02-02 SSH 隧道

## 目标

通过跳板机连接只能内网访问的数据库。对 MySQL / PostgreSQL / Doris / SelectDB / Elasticsearch / Redis 都生效；SQLite 不适用。

## 范围

1. 允许新增依赖 `ssh2`（及 `@types/ssh2`）。确认 `electron-builder.yml` 打包后能正常加载（ssh2 的原生加速模块是可选的，缺失时会退回纯 JS，不要求编译通过）。
2. 连接新增 `ssh?` 配置（旧数据缺省为未启用）：`enabled`、`host`、`port`（默认 22）、`user`、`authMode: 'password' | 'key' | 'agent'`、`privateKeyPath`；SSH 密码和私钥口令是两个独立的密文字段，和数据库密码一样用 `SecretCodec` 加密保存，发给界面的只有 `hasPassword` / `hasPassphrase` 这类布尔值；编辑时留空表示不修改。
3. 新模块 `src/main/db/tunnel.ts`：用 ssh2 建立连接，在 `127.0.0.1` 的随机端口上开本地监听，每个进来的连接用 `forwardOut` 转发到目标主机和端口；提供 `close()`；SSH 连接断开时通知上层。
4. `ConnectionManager` 接入：
   - 新增 `async ready(connectionId): Promise<Driver>`：需要隧道时先打开隧道，再用改写过的主机和端口（`127.0.0.1:<本地端口>`）创建驱动；并发调用共用同一个进行中的 Promise；
   - `ConnectionManager` 自己的所有异步方法都先 `await this.ready(...)`；同步的 `driver(id)` 保留，隧道连接尚未就绪时抛出清晰的错误；
   - 主进程里直接同步调用 `manager.driver(...)` 的地方（`src/main/ai/service.ts`、`src/main/ai/tools.ts`、`src/main/mcp/*`）改为先 `await manager.ready(...)`；
   - `test()` 临时开隧道，测完关闭；`disconnect()` / `closeAll()` 关闭隧道；隧道意外断开时清掉该连接的驱动和会话，下次使用自动重连。
   - Elasticsearch 的地址可能是完整 URL：从 URL 里取出真实目标主机和端口，再把地址改写成指向本地端口（保留协议和路径）。
5. 连接对话框新增「SSH 隧道」分组：启用开关、主机、端口、用户名、认证方式、密码或私钥文件（文件选择按钮）与口令。SQLite 不显示。
6. 报错要能分清是哪一段失败：SSH 连不上 / SSH 认证失败 / 跳板机到数据库不通。

## 设计预裁决

- 主机密钥校验：首次连接记下指纹（存到应用数据目录的 `known_hosts.json`），之后指纹变化时拒绝连接并提示用户去连接对话框里确认后重置。不做「一律信任」。
- `authMode: 'agent'` 使用环境变量 `SSH_AUTH_SOCK`；取不到时给出明确报错。
- 隧道只监听 `127.0.0.1`，不监听其他地址。
- 一条已保存的连接对应一条隧道，驱动的连接池和查询会话共用它。

## 验收

- vitest（不依赖外部 SSH 服务）：用 ssh2 自带的 `Server` 在测试里起一个本地 SSH 服务，经隧道访问一个本地 TCP 服务并验证数据往返；密码认证、密钥认证、认证失败、目标不可达、指纹变化被拒、隧道断开后重连各有用例；docker 示例库可用时，经隧道跑通一次 MySQL 或 PostgreSQL 的 `serverVersion()`。
- 密文字段不出现在 `listConnections()` 的返回里。
- 不启用 SSH 的连接行为不变（原有全部用例通过）。
- 通用验收见 `README.md`。本卡为**完整流程、实现升档**。
