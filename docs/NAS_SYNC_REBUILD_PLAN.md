# Neo Ledger NAS 稳定运行与同步重建方案

## 已确认的故障

2026-12-03 对 `https://ledger-nas.985251.xyz/api/health` 连续探测两轮时，响应混有 HTTP 200、500 和 Cloudflare 502；第二轮 6 次中只有 1 次 200、1 次应用 500（正文为 Miniflare `Error: Network connection lost.`）、4 次 Cloudflare 502。同一时段，健康检查成功时数据库和 schema 检查均通过；未登录访问账本/账户/交易 API 返回预期 401。网页强制刷新后可以正常加载并以 NAS 账号登录。

这说明 NAS 的持久数据库和部分 API 可用，但当前运行方式的请求处理不稳定。Cloudflare Tunnel 不是唯一根因。当前容器将生产流量交给 `wrangler dev --local`，它通过 Miniflare/workerd 的本地代理和循环连接运行应用。Cloudflare Workers SDK 有报告记录这个本地代理在连接关闭/重用竞态时返回 `Network connection lost` 和 500；只升级 Wrangler 或仅禁用 Node keep-alive 超时并不能证明所有情况都消失。[workers-sdk #15451](https://github.com/cloudflare/workers-sdk/issues/15451) [workers-sdk #14848](https://github.com/cloudflare/workers-sdk/issues/14848) [workers-sdk #14641](https://github.com/cloudflare/workers-sdk/issues/14641)

## 2026-12-03 复核记录

- 极空间管理页面显示 `neo-ledger-nas` 与 `neo-ledger-backup-agent` 均运行。NAS Compose 项目位于 `/SATA-1-4T/Docker/neo-ledger`，主服务端口映射 `3001:3000`、数据映射 `./data:/app/.wrangler`、备份目录映射 `./backup:/app/backup`。当前构建上下文来自项目内 `nas-rebuild-20261203/neo-ledger-nas-rebuild-20261203`。Compose 与项目存储位置相互吻合；尚未从 Docker inspect 单独核对容器的 Mount.Source。
- 主服务日志仍有 `[wrangler:info]`，说明新建的 2026-12-03 容器仍由 Wrangler/Miniflare 本地代理承接生产请求，并非 Node 候选运行时。用户手机已确认仍不能同步；因此仅有网页能登录或 `/api/health` 成功不能作为 API 稳定或跨设备互通的证据。
- 公开 `/api/health` 可返回 HTTP 200；未认证 `/api/ledgers`、`/api/accounts`、`/api/sync` 返回预期 401。历史多次连续探测曾出现应用 500 和 Cloudflare 502。NAS 局域网 `192.168.5.134:3001` 从当前 Mac 请求超时，公网 Cloudflare Tunnel 则能到达服务。匿名探测没有用户会话，不能验证登录后同步 API。
- 备份代理项目位于 `/SATA-1-4T/Docker/neo-ledger/backup-agent-stack/compose-20261124-final`，以只读方式挂载 NAS 数据目录。2026-12-03 通过代理对最新 NAS 数据库重新加密上传，OCI 返回成功：`2026-12-02T18:29:45.614Z`，37,720 bytes，SHA-256 `a633ba1b26c589371152b2cecea6cd495a88e88e80021a848779118dba0a0c2f`，snapshot `cf62c6bd-2ce5-441a-ba5b-2603bb050293`。随后再次从 OCI 下载并解密到 sidecar 的隔离恢复候选目录，manifest 与 SQLite 校验通过，确认 `users=1`、`ledgers=4`、schema 41；输出明确显示 NAS data 未改动。**数据库恢复点现已验证**；尚未用该库启动隔离 Node 应用。
- 用户表示可以丢弃旧测试数据；不过当前最新数据库快照仍包含 1 个账号和 4 个账本，安全规则要求保留可恢复点。已验证 OCI 数据库恢复点，并将从 NAS 管理界面核实的当前 Compose 保存到本地恢复副本 `release-artifacts/nas-upload/pre-rebuild-compose.yml`（SHA-256 `c867dab0ec4d7d93aa85c2a11a776537c770c2a45afea148f2f76f823e8ff430`）。NAS sidecar 中另存 Compose 的尝试失败，但线上 Compose 未变；因此仍保留主容器及其数据挂载，等待实机候选启动和主机级部署通道。
- 本地候选 Node 镜像已用隔离 SQLite 验证启动、健康探针、并发读请求、写后读及数据库缺失时拒绝意外建库；没有在 NAS 上部署。`npm audit --omit=dev` 当前为 0 个生产依赖漏洞。
- 线上切换仍未满足本仓库强制条件：必须先确认实际数据库卷/路径、取得并验证可恢复数据库和配置备份，并做隔离恢复演练。用户愿意放弃历史测试数据，但该要求不免除 live 变更前的备份与挂载核对。

另一个发布一致性问题：公网健康响应报告服务版本 `1.1.0`，而当前仓库 `app/app-version.ts` 为 `1.1.1`。这表示 NAS 正在运行的包与当前工作区不是同一构建；后续发布必须校验构建版本、镜像摘要和代码来源，不能只看 Compose 显示“构建成功”。

## 2026-12-03 本地 Node 候选进展

已加入独立 `build:nas` / `start:nas` 路径、Node Dockerfile 和候选 Compose，以及 `better-sqlite3` D1 兼容层。候选构建以临时 Vite alias 把 `cloudflare:workers` 绑定切换到 Node 运行时；构建后自动移除临时配置，不改变默认构建入口。候选必须显式提供绝对路径 `NEO_DB_PATH`，并在连接时启用 WAL、外键和 5 秒 busy timeout。候选 Compose 沿用现有 `/app/.wrangler` 持久卷，并使用备份 sidecar 当前固定读取的 D1 SQLite 路径，使 OCI 加密快照继续覆盖同一数据库文件。

隔离验证结果：Node 生产构建成功；Node 服务启动成功；临时数据库 health 为 200、schema 42，SQLite `integrity_check` 为 `ok`，数据库权限为 `0600`；60 个并发 health/账本 API 请求全部返回 200，没有服务端 5xx；通过账本创建 API 写入后，再由读取 API 读回成功，覆盖了 D1 批事务路径；缺失 DB 文件时进程按预期拒绝启动。Docker Compose 结构校验通过，Node 22 候选镜像干净构建成功。首次构建曾将超过 4GB 的本机目录作为上下文；已补充 `.dockerignore` 排除数据、备份、密钥配置、release 包和其他项目，最终构建上下文降至约 18MB。这个结果只证明容器候选可运行，不证明 NAS 实际持久卷已接入，也不证明手机/桌面端已完成读写互通。

已验证数据库文件缺失时 Node 进程会拒绝启动；只有首次安装显式提供 `NEO_DB_ALLOW_INIT=1` 才创建隔离候选库。初次初始化后必须从部署环境移除此开关，否则挂载丢失时仍有新建空库的风险。数据库文件权限设置为 `0600`。

实现过程中发现默认 Cloudflare 构建当前未能解析 `cloudflare:workers`（Rolldown unresolved import）。当前工作区把 Git 跟踪的 `vite.config.ts` 标为删除；该文件原本装配 Cloudflare Vite plugin 和项目站点 plugin。没有恢复它，以免覆盖用户现有工作区改动。需要单独决定如何恢复 OCI/Cloudflare 构建链，不能把一次 NAS Node 构建当成全平台发布验证。Node 适配层仍需在隔离环境验证事务失败回滚、迁移中断恢复、登录/会话、离线幂等，以及手机和桌面实际请求。

NAS 管理 UI 已能读取 Compose，但有效运行目录与当前代码仓库之间通过上传源码归档关联。已确认的业务卷映射为项目下 `./data:/app/.wrangler`；备份 sidecar 固定读取 `state/v3/d1/miniflare-D1DatabaseObject/faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`。切换前仍要从容器检查确认此路径实际位于持久化卷，下载 OCI 加密快照并完成隔离解密/完整性/启动演练。候选 Node Compose 目前是仓库相对路径模板，不能原样粘贴到 NAS 项目里；应制作含锁定版本镜像、显式环境、稳定 `./data` 卷路径的 NAS 部署包。

## 目标拓扑

```text
Android / iOS / macOS / Windows / Web
                 │ HTTPS: ledger-nas.985251.xyz
                 ▼
         Cloudflare Tunnel（仅回源）
                 ▼
     Neo Ledger 单体 Node.js 生产服务
       ├── 兼容现有 HTTP API 和登录 Cookie
       ├── SQLite 主库，持久卷挂载保持在 NAS ./data
       └── /api/health 就绪探针 + 限长日志

NAS 只读备份代理 ──加密、限 3 份──> OCI
                 OCI 不提供业务登录、写入或自动切主
```

## 面向本次重建的执行版方案

用户已说明旧数据属于测试数据，可以不迁移；这只决定新实例可从空库开始，不改变“切换前要先有可恢复副本”的硬性运维规则。执行方案压缩为一个主服务、一个 SQLite 主库、一个只读备份代理：

1. **把恢复点跑通一次**：在 NAS 备份代理容器中运行 `node /opt/neo-ledger-backup/backup-agent.mjs prepare-restore`。只会向 `/backup/restore-candidate-*` 写候选文件；必须确认 OCI 下载摘要、解密、manifest、SQLite integrity 均通过，并用候选库启动隔离应用。不要将其复制回主 `data`。
2. **制备一个自包含 NAS 发布目录**：源码与 Compose 放在 Neo Ledger 项目根目录下固定子目录；Compose 的构建上下文固定指向该发布目录，持久卷固定使用 `./data:/app/.wrangler`，禁止 `../../data` 这类依赖源码层级的路径。运行 Node.js 正式 HTTP 服务，单进程访问现有 D1 SQLite 路径，单实例、无 Wrangler/Miniflare 代理，无 Redis、无双写、无额外数据库服务。
3. **新旧服务不并跑写库**：备份验收通过后，维护窗口停止旧主容器；先构建 Node 镜像，再以同一稳定 data 挂载启动。若用户选择弃用旧测试数据，只在首次初始化阶段显式启用 `NEO_DB_ALLOW_INIT=1` 并在初始化后立即移除；不可通过改数据库路径来“解决”挂载问题。旧容器/镜像/源码目录暂留用于快速回退，先不动 SafeVault、sidecar、配置或其他 NAS 项目。
4. **验证功能后再清理**：健康探针连续稳定且无 5xx；同一个 NAS 账号可在网页、Android、桌面端登录；网页创建带唯一标记的账本/流水，手机读到后再由手机写入并由网页读到；服务器重启后数据仍在。OCI 继续只接收加密 SQLite 快照，验证一轮新快照的摘要与隔离恢复。
5. **按清单小步清理**：仅在同步验收、备份恢复均通过后，盘点 NAS 项目内过时源码包/旧镜像/临时测试目录；每个对象记录路径、用途与是否被 Compose 引用，再删除明确废弃项。始终保留最新 OCI 恢复点和一个旧版本回滚目录；不得触及 `data`、当前备份、密钥或其他项目。

### 当前明确阻塞项

数据库恢复点已在 NAS backup-agent 的隔离候选目录通过解密、manifest、SQLite 完整性和行数校验。当前 Compose 副本已保存到本地恢复包目录。实机应用隔离启动仍未完成，因为 backup-agent 容器没有 Docker socket，不能创建候选容器。Mac 到 NAS 的严格 SSH 仍在 banner 阶段超时；极空间 Docker UI 可查看/编辑 Compose，但没有用于验证新容器的独立候选资源管理接口。一次从侧车终端写当前 Compose 备份文件的尝试因 UI 文本输入破坏命令而失败，未影响线上服务。故不能删除/停止主容器或清理数据目录。

已额外准备 NAS 项目根目录结构的 Node 发布包生成器 `deploy/nas/package-node-project.sh` 和根目录 Compose 模板 `deploy/nas/compose.nas-root.yml`。Compose 使用明确环境变量白名单（不把整份 `.env` 注入服务）、固定 `./data:/app/.wrangler` 挂载，并将 NAS 的认证/主站 origin 设为 `https://ledger-nas.985251.xyz`。已用 Docker Compose 配置解析验证相对路径解析到项目根目录 `data`，发布包生成成功（7.1 MB），包内清单扫描未发现数据库、备份、`.env` 或私钥文件。候选包 `release-artifacts/nas-upload/neo-ledger-nas-node-20261202T182641Z.zip` 尚未上传或启动。

## 运行时选择

NAS 不再把 `wrangler dev --local` 当生产 HTTP 服务器。改用项目支持的 Node.js 生产服务（优先评估 Vinext standalone Node 运行；若关键 API/Server Actions 不兼容，则改用官方 Next.js Node 生产服务器），用本地 SQLite 适配层维持现有 API 语义。Cloudflare Workers 部署仍可独立保留给 OCI/网页静态发布，但不会成为 NAS 的业务数据库。

## 2026-12-03 后续复核

- 公网即时探测：`ledger-nas.985251.xyz/api/health` 返回 200、版本 1.1.0、database/schema/configuration 均为 ok；未认证 `GET /api/ledgers` 返回预期 401。OCI 的 `/api/health` 返回版本 1.1.1。健康接口不能代表带认证的账本/账户/同步 API 已稳定，手机之前记录的 API 500/502 仍待实机回归。
- 本地 Node 候选容器 `neo-ledger-candidate-diagnostic` 使用独立临时 SQLite，通过合成用户登录、`POST /api/ledgers` 创建账本并由 `GET /api/ledgers` 读回；数据库 `integrity_check=ok`；60 个并发健康请求均返回 200。该验证不触及 NAS/OCI 数据，且不代表真实手机同步验收。
- NAS Docker UI 确认 `neo-ledger-nas` 和 `neo-ledger-backup-agent` 运行中，SafeVault 与 personal-database 也在同一 NAS Docker 中运行。Compose 文本显示端口 `3001:3000` 和 `./data:/app/.wrangler`，但本轮无法从容器详情读取 Docker inspect 的主机端 `Mount.Source`，所以不能声称现有数据库挂载源已核实。
- 极空间上传队列的“全部开始”会同时启动候选镜像上传以及先前排队的 Desktop/Users 等任务；没有发现安全的单项启动入口。没有启动或删除这些传输，也未停止线上账本容器。候选镜像仍未传到 NAS，故未在 NAS 启动新版本。
- 按用户最新指示，重建首发实例可从空测试库初始化；但安全操作仍应固定数据库路径、禁止意外自动建库、保留 OCI 快照及 Compose 回退副本。清理范围限 Neo Ledger 已明确标记的容器/发布材料，SafeVault、personal-database、其他 Docker 项目、未知结果的队列任务不纳入。

### 本次剩余阻塞

要完成 NAS 重建和真实手机/网页/桌面读写互通，需要：通过 Docker UI 导出/查看当前容器详情中的实际挂载源；把单项上传改为安全传输（例如挂载 NAS SMB 共享后仅复制候选镜像，或在极空间任务中心提供只启动候选任务的控件）；然后在同一持久化路径做停止旧服务、构建/启动单容器 Node 服务和真实多端读写回读。当前仍未完成生产切换，也未证明跨端同步已通。

这项改动只换运行时和数据库适配层，不重写手机客户端 API。所有客户端固定使用 `https://ledger-nas.985251.xyz`，Cookie 只在这个 origin 内发送；服务端单库是真相来源，在线请求直接读写 NAS。离线队列仍按 origin、账号、账本分区并使用幂等键；服务器确认成功才移除队列项。

## 数据库与启动可靠性

1. 保持现有 NAS `./data` 持久卷来源稳定；新服务使用同一 SQLite 文件路径，先在隔离候选上做兼容性和 schema 校验。不得让不同容器同时打开业务库写入。
2. Node SQLite 连接在启动时设置 WAL、`busy_timeout`、外键检查；一个进程负责所有业务写入。迁移用单进程互斥锁，迁移完成前 readiness 返回失败。
3. 使用绝对、可配置的数据库路径；启动时拒绝意外空路径、错误路径和无法识别的 schema，不能自动创建一个看似健康的空库。
4. 健康检查同时验证数据库可读、schema 版本受支持及必要表存在。API 不再返回运行时代理 500；结构化日志只记录 request ID、路由、阶段和错误类别，不记录 Cookie、密钥、SQL 参数、财务数据。
5. Compose 采用单一 app 容器、固定端口 `3001:3000`、明确资源上限、非 root 用户、只读根文件系统（可写目录单独挂载）和最多 3 个轮转日志文件。Tunnel 继续只连接 NAS，不开放路由器入站端口。

## 重建顺序

1. 在本机工作区继续完善 Node 生产启动路径和 SQLite 适配器；Worker/D1 API 合约保持不变。依赖版本锁定，不用 `latest`。
2. 用隔离测试数据库构建镜像；验证登录、会话 origin、账本/账户/流水 CRUD、同步 revision、幂等重放和健康探针。做重复短请求、并发写入与取消请求压力检查，确认无 500/502 和进程退出。
3. 生产切换前，按仓库安全规则生成当前 NAS 数据库及必要运行配置的可还原备份，离线验证 SQLite integrity 和恢复候选启动。即使用户允许丢弃旧测试数据，也不能跳过这项变更前保护要求。
4. 记录并核对 Compose 生效配置、宿主机映射和容器实际挂载；新旧版本共用同一个 `./data` 主库路径。新容器先用隔离候选库启动，不得并行写入正式库。
5. 候选通过后，由维护窗口停止旧主容器，再切换单一主容器到 Node 版本。备份 sidecar 在验收期间保持只读且不重启；Tunnel 路由只在健康检查证明回源变化必要时才调整。
6. 验收 NAS `/api/health` 连续稳定、容器不重启、API 无 5xx，账号和预期账本存在。浏览器、手机和桌面端都以同一个 NAS 地址登录。
7. 用唯一标记做双向验收：网页写一笔，手机/桌面读回；手机再写一笔，网页/桌面读回；检查幂等重试只产生一条记录。用户可在安全规则正式启用后删除验收记录。
8. 最后验证 sidecar 能从 NAS 只读 SQLite 快照、加密并上传 OCI，OCI 返回可校验的版本/摘要；恢复仅在隔离候选演练。NAS 与 OCI 各保留最多 3 份。

## 清理边界

在新服务完整通过上述验收之前，不删除现容器、现数据卷、备份 sidecar、唯一回滚配置、密钥、未知结果的测试目录或源码包。验收后按目录盘点并分类，只删除能证明过时且已有恢复点的构建包和测试临时文件。SafeVault、其他容器和其他共享卷不属于清理范围。

## 完成标准

- NAS 上运行稳定的 Node.js 生产服务器，不再用 Wrangler/Miniflare dev proxy 承接用户请求。
- 所有客户端使用同一 NAS HTTPS origin、同一 NAS 账号和同一持久 SQLite 数据库。
- API 健康检查与重复/并发请求稳定，无 500/502；进程和数据库在容器更新后仍可恢复。
- 完成网页→手机/桌面、手机→网页/桌面的真实写入读回，并验证幂等。
- OCI 仅持有最多 3 份经校验的加密 NAS 快照，不承接业务读写。

## 2026-12-03 最新线上复核（重建后）

- 极空间 Docker UI 显示 Neo Ledger 项目创建时间为 2026/12/3、容器 1/1 运行；backup-agent 也为 1/1 运行。界面中的容器运行状态不能作为应用就绪证明。
- 重建后从公网请求 `https://ledger-nas.985251.xyz/api/health` 收到 Cloudflare HTTP 502；未登录 `/api/ledgers` 收到应用 HTTP 401（该状态本身符合预期）；`/api/sync` 收到 Cloudflare HTTP 502。再次请求站点首页得到 HTTP 500，正文为 `Miniflare ... Error: Network connection lost.`。这直接证明当前公开流量仍由 Wrangler/Miniflare 运行路径提供，Node 候选尚未真正接管线上服务。
- 当前 Mac 对 NAS 局域网 `192.168.5.134:3001` 的连接在 8 秒内超时，无法从本机直连容器确认其启动日志或 Docker Mount.Source。UI 上现有 Compose 可见的旧版本与新候选之间还需再次核对，不能仅凭项目创建日期认定新 Dockerfile 已构建。
- 本机已保留并验证过 OCI 加密数据库恢复点和 Compose 回退副本，候选包与锁定镜像配置留在本地。此轮没有删除容器、数据、备份、发布文件，也没有更改 NAS 数据库路径。
- 下一步应在极空间 UI 的 Neo Ledger 项目详情中核对实际 Compose：必须确认镜像/构建上下文明确指向 `Dockerfile.node` 与 Node 候选源码、启动命令为 Node/Vinext，而不是 `wrangler dev`；检查 `NEO_DB_PATH` 与挂载 `./data:/app/.wrangler` 保持一致。随后重建并从容器日志确认 Node 服务器启动，再连续验证 `/api/health` 与已认证 API。当前由于公网响应仍是 Miniflare，不能进入多端读写验收或清理阶段。
