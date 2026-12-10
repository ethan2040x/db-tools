# E02-02 SSH 隧道

## 目标

经跳板机连接只能内网访问的数据库。对 MySQL / PostgreSQL / Doris / SelectDB / Elasticsearch / Redis 生效，SQLite 不适用。

## 关键决策

- 依赖：新增 `ssh2@1.17.0`（dependencies）和 `@types/ssh2@1.15.6`（devDependencies），写法与 package.json 中其他依赖一致，都是固定版本号。electron-vite 6 默认把 dependencies 作为主进程的外部依赖，构建产物里是 `require("ssh2")`。
- 打包：`electron-builder.yml` 新增排除项 `cpu-features`、`nan`、`ssh2/lib/protocol/crypto/{src,build}`，并设 `npmRebuild: false`。
  - 原因：ssh2 的两个原生加速模块都在 `try/catch` 里加载，失败时自动退回纯 JS。本机 `cpu-features` 是按 Node ABI 编译的，在 Electron 45（ABI 150）下实测加载失败并被 ssh2 忽略，ssh2 仍然正常工作。
  - 生产依赖中除这两个模块外没有原生模块，所以关掉 rebuild 不影响其他依赖，打包也不再需要 node-gyp 工具链。
  - 未实际运行 `npm run dist`。
- 存储：`StoredConnection.ssh` 是可选字段，存 `passwordEnc` / `passphraseEnc` 两个独立密文，都用 `SecretCodec` 加密。
  - `toInfo` 只给 `hasPassword` / `hasPassphrase`。
  - `resolveInput` 沿用“undefined 表示不修改”的规则：没传值时从已保存的数据里补回。保存时只保留已知字段，界面传回的 `hasPassword` 等不会写进存储。
  - 切换认证方式后，用不到的密码、口令和私钥路径会被清掉（自主决定，避免多余的密文留在本机）。
  - 旧数据没有 `ssh` 字段，读取时视为未启用。
- 主机指纹：保存在 `AppStore` 新增的 `known_hosts.json` 中（写法同其他 JSON：临时文件 + rename，权限 600）。
  - 键为 `host:port`（host 转小写），值为 OpenSSH 写法的 `SHA256:…` 指纹和密钥类型。
  - 首次连接在认证通过后才记录；之后指纹变化就拒绝连接，报错中列出记录的指纹和当前的指纹。
  - 连接对话框识别到这类报错时显示「信任新指纹」：先弹原生确认框展示新指纹，用户确认后调用新增的 `connections:trustHostKey(host, port, fingerprint)`。写入的是用户看到并确认过的那个指纹，而不是“删掉记录、下次重新首次信任”，这样确认和重连之间指纹再被换掉，也不会被自动信任。
- `tunnel.ts`：用 ssh2 连接跳板机，在 `127.0.0.1:0` 上开监听，每个进来的连接用 `forwardOut` 转发，提供 `close()` 和 `onClose()`。
  - keepalive 为 15 秒 × 3 次，readyTimeout 为 15 秒。
  - 密码认证时追加 keyboard-interactive，用同一个密码回答。
  - 私钥先用 `utils.parseKey` 预解析，口令缺失或错误时能给出明确提示。
  - agent 认证读取 `SSH_AUTH_SOCK`，取不到时报 config 错误。
- 分段报错：`SshTunnelError.kind` 取值为 connect / auth / hostkey / forward / config，对应的报错开头分别是“SSH 连不上跳板机”、“SSH 认证失败”、“SSH 主机指纹…不一致”、“跳板机到数据库不通”。
  - 目标不通的判断：不在打开隧道时先连一次目标做探测，因为空连接会计入 MySQL 的 `max_connect_errors`，可能导致跳板机 IP 被封。改为隧道记录最近一次 `forwardOut` 失败的原因，`ConnectionManager` 在驱动报错时用 `tunnel.explain(e)` 换成“跳板机到数据库不通”。后续有转发成功时清掉这条记录。
- `ConnectionManager`：
  - 新增 `async ready(id)`。同一连接并发调用时共用进行中的 Promise。`disconnect` 会把进行中的打开标记为作废，打开完成后立即关掉隧道，避免出现脱离管理的隧道。
  - 自身方法统一经过 `use(id, fn)`：先 `await ready()`，出错时再调用 `explain`。
  - 同步的 `driver()` / `defaultDatabase()` 保留：不走隧道的连接行为不变；走隧道但还没就绪时，抛出“经 SSH 隧道访问，隧道还没有建立”。
  - `test()` 临时开隧道，测完关闭。`disconnect` 先关驱动再关隧道。隧道意外断开时经 `onClose` 调用 `disconnect`，清掉驱动、会话和快照，下次使用时自动重连。
  - 构造函数新增两个可选参数 `hostKeys`（默认就是 store）和 `tunnelOptions`，原有调用不受影响。
- 主进程里同步调用 `manager.driver()` 的地方：
  - `tools.ts`：`runDbTool` 先 `await manager.ready()`。`readonlyRejection` 改为 async，两个调用方（`agent-claude.ts`、`mcp/session.ts`）都已在 async 上下文中，改成 await。
  - `service.ts`：`serverVersion` 和 `dialectOf` 改为先 `ready()`。隧道建不起来时 `dialectOf` 返回 undefined，对话照常进行，之后的工具调用会给出具体原因。
  - IPC 的 `db:defaultDatabase` 先 `ready()` 再取值。
  - `mcp/external.ts` 原本就只在 `isConnected` 时才同步调用，无需改动。
- Elasticsearch 的完整 URL：目标端口的解析与 `ElasticsearchDriver` 一致（http 没写端口时用端口框，https 默认 443，http 默认 80）。改写时只替换主机和端口，保留协议和路径；IPv6 的方括号会去掉。
- 界面：连接对话框在 SSL 行下面新增「SSH 隧道」复选框。勾选后依次显示跳板机（主机 + 端口）、SSH 用户名、认证方式（分段按钮：密码 / 私钥 / SSH agent）、密码或私钥文件（带文件选择按钮）与口令，以及说明文字。
  - SQLite 不显示这一组。
  - 从没配置过 SSH 的连接不会写入 `ssh` 字段。
  - 结果区的文字加了 `overflowWrap: anywhere`，长指纹会换行，不再被截断。
- **修复轮（评审 APPROVE 附 1 个 MEDIUM 和 4 个 LOW，主控逐条判定成立，2026-12-10）**：
  - M1（转发失败的记录导致无关错误被误报成“跳板机到数据库不通”）：
    - `forwardError` 记下发生时间。只有同时满足两个条件才改写：(a) 失败发生在 `FORWARD_ERROR_WINDOW_MS`（5 秒）之内；(b) 驱动报的是连接类错误。SQL 语义错误一律原样返回。
    - (b) 由新增的 `isConnectionError()` 统一判断，沿 `cause` 链检查（undici 的 `fetch failed` 把真实原因放在 cause 里）。
      - 错误码：ECONNRESET / ECONNREFUSED / ECONNABORTED / EPIPE / ETIMEDOUT、mysql2 的 `PROTOCOL_CONNECTION_LOST`、undici 的 `UND_ERR_SOCKET` / `UND_ERR_CONNECT_TIMEOUT` / `UND_ERR_CLOSED`。
      - 文本：pg 的 `Connection terminated unexpectedly` / `timeout exceeded when trying to connect`，ioredis 的 `Connection is closed`，以及 `other side closed`、`socket hang up`、`Handshake inactivity timeout`、`Connect Timeout` 等。
    - 改写时在末尾附上“原始错误：…”。
    - 补了 3 个用例：
      - `SshTunnel.explain` 的单元用例：语义错误不改写，连接类错误改写，超过时间窗口不改写，转发成功后清掉记录。
      - `isConnectionError` 的正反例。
      - docker 上 PostgreSQL / MySQL 各一组：拒绝一次转发后，新开会话报“不通”并附原始错误；连接池里已有连接上查不存在的表，原本的 SQL 错误不被改写。
    - 反向验证：临时去掉这两个条件后，上述用例失败。
  - L1：首次连接写入指纹前再 `getHostKey` 一次。已有记录且不一致时，按指纹变化报错并关闭 client；写盘失败时同样先关闭 client，再抛 config 错误。
  - L2：在 `connect` 之前就挂上常驻的 close 监听（用 `closedEarly` 标记）。如果 'ready' 之后、本地监听就绪之前 SSH 已断开，`open()` 会关掉本地监听，并抛出“SSH 连接在隧道就绪前断开”，由上层的 `ready()` 收到。从检查标记到构造函数挂上 close 监听之间是同步执行，不会漏掉断开事件。
  - L3：`elasticsearch.ts` 只改了一处判断：从区分大小写的正则改为解析后的 `url.protocol !== 'https:'`，与 `tunnelTarget` 一致。补了用例：`HTTPS://es.internal/p` 加端口 9201 时，两边都按 443 处理，驱动地址为 `https://es.internal/p`。
  - L4：测试用的 SSH 服务记录 `authentication` 事件数。断言指纹变化时为 0，即密码没有发给冒充的主机。
  - L5：README 补了三点：“测试连接”认证通过后也会记下指纹；本机其他进程也能连上隧道端口（与 `ssh -L` 相同）；SNI 是 127.0.0.1，依赖 SNI / 域名路由的托管服务（含部分云上的 PostgreSQL / Redis 代理）可能连不上。

## 修改内容

修复轮：`src/main/db/tunnel.ts`（M1、L1、L2，以及 L3 的注释）、`src/main/db/elasticsearch.ts`（L3，只改一处判断）、`tests/ssh.test.ts`（新增 5 个用例，并补强指纹用例）、`README.md`（L5）、本日志。

首轮：

- 新增：`src/main/db/tunnel.ts`、`tests/ssh.test.ts`（23 个用例）、`e2e/smoke-ssh.mjs`。
- `src/shared/types.ts`：新增 `SshAuthMode`、`SSH_DEFAULT_PORT`、`SshConfig` / `SshInput` / `SshInfo`、`usesSshTunnel()`；`ConnectionInput.ssh?`、`ConnectionInfo.ssh?`。
- `src/main/store.ts`：SSH 密文字段；`known_hosts.json`；`HostKeyStore`、`KnownHostRecord`、`hostKeyId`。
- `src/main/db/manager.ts`：`ready()`、隧道生命周期、`use()` / `explain()`。
- `src/main/ai/tools.ts`、`src/main/ai/service.ts`、`src/main/ai/agent-claude.ts`、`src/main/mcp/session.ts`：改为先 `await manager.ready()`。
- `src/main/ipc.ts`、`src/shared/api.ts`、`src/preload/index.ts`：`connections:trustHostKey`；`db:defaultDatabase` 先 `ready()`。
- `src/renderer/src/components/ConnectionDialog.tsx`：SSH 分组、「信任新指纹」。
- `electron-builder.yml`：排除原生加速模块，`npmRebuild: false`。
- `package.json`：只在 dependencies 中加了 `"ssh2": "1.17.0"`，在 devDependencies 中加了 `"@types/ssh2": "1.15.6"`；存量的 `icon` 脚本行原样保留。`package-lock.json` 只新增 ssh2 及其依赖（asn1、bcrypt-pbkdf、tweetnacl、cpu-features、buildcheck、nan、@types/ssh2）。
- `README.md`：功能里的 SSH 隧道段落、架构、测试、已知限制。

## 验证（命令与结果）

- `npm run typecheck`：通过。
- `npx vitest run tests/ssh.test.ts`：23 个用例全部通过。其中经隧道访问 MySQL 13306 和 PostgreSQL 15432 的用例实际执行了：
  - `serverVersion`、`listDatabases`；
  - 只读 + 隧道：DELETE 和 applyChanges 被拒，`SHOW transaction_read_only` / `@@transaction_read_only` 返回 on / 1，表数据页的 keyColumns 为空。
- `npx vitest run`：10 个文件中 9 个通过、1 个跳过；165 个用例通过、1 个跳过（既有）。
- `npx electron-vite build`：成功，`out/main/index.js` 中是 `require("ssh2")`。
- `ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron -e "require('ssh2')…"`：ssh2 在 Electron 45 下可以加载并生成密钥；`cpu-features` 加载失败，被 ssh2 忽略，不影响使用。
- `node e2e/smoke-ssh.mjs`：通过（设置 `SSH_SHOTS=<目录>` 可保存截图）。
- `node e2e/smoke-safety.mjs`、`node e2e/smoke-history.mjs`：通过，连接对话框的改动没有影响已有流程。

修复轮后重跑：

- `npm run typecheck`：通过。
- `npx vitest run tests/ssh.test.ts`：28 个用例全部通过，docker 上 PostgreSQL / MySQL 的用例实际执行了。
- `npx vitest run`：10 个文件中 9 个通过、1 个跳过；170 个用例通过、1 个跳过（既有）。
- `npx electron-vite build`：成功。
- `node e2e/smoke-ssh.mjs`：通过。

## 风险与遗留项

- 未实际运行 `npm run dist`，打包后 ssh2 的加载只在 Electron 运行时下用 `require` 验证过。
- 只支持一级跳板机；不读取 `~/.ssh/config` 和系统的 `~/.ssh/known_hosts`。私钥只支持 ssh2 能解析的 OpenSSH / PEM 格式。
- 经隧道访问 HTTPS 的 Elasticsearch 时，SNI 和 Host 是 `127.0.0.1`。依赖域名路由的托管服务（如 Elastic Cloud）无法经隧道访问，README 已写明。
- “跳板机到数据库不通”依赖隧道记录的最近一次转发失败。查询页的会话执行错误以结果行的形式返回（不抛异常），所以不会被改写成这句话，只有连接、测试、元数据和表数据这几条路径会改写。
- 隧道意外断开后，侧边栏仍显示“已连接”，下次操作时会自动重连。界面上没有单独的断开提示（任务卡未要求）。
- 主机指纹按 `host:port` 记录。同一台跳板机用不同写法（域名和 IP）访问时，会被当作两台主机分别记录。

## 测试与评审结果（主控补充）

- 流程：完整流程，实现升档；两轮实现（首轮 + 一轮修复）。
- 测试：首轮由测试 Subagent 执行全部验收命令通过（typecheck、vitest 165 通过 1 既有跳过、build、Electron 运行时加载 ssh2、`e2e/smoke-ssh.mjs` / `smoke-safety.mjs` / `smoke-history.mjs`）。修复轮后主控复跑：typecheck 通过；vitest 170 通过、1 个既有跳过；build 成功；`smoke-ssh`、`smoke-safety` 通过。
- 评审：APPROVE。1 个 MEDIUM（转发失败记录导致无关错误被误报成“跳板机到数据库不通”）和 5 个 LOW 全部在修复轮修掉。评审实测确认：指纹变化在发送密码之前拒绝；密文字段不外泄；隧道断开后能自动重连。
- 遗留：没有实际运行 `npm run dist`，打包后加载 ssh2 只在 Electron 运行时下验证过；隧道意外断开后界面没有提示；主机指纹按 `host:port` 记录；不支持多级跳板，不读取 `~/.ssh/config`。
