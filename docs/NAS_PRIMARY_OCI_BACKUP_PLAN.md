# NAS 主数据与 OCI 灾备备份方案

## 目标与数据边界

- 极空间 NAS 是唯一主数据库，所有需要共享同一账本的平台都连接 NAS 上的 Neo Ledger HTTPS 地址。
- OCI 只保存 NAS 数据库的加密、版本化备份；日常不登录 OCI 记账，不接受 NAS 用户的业务写入。
- 备份是单向的 `NAS → OCI`。OCI 不与 NAS 双主写入，也不做自动反向合并。
- NAS 现有 SQLite/D1 数据、账号、账本和关联表作为唯一权威数据；切换过程不迁移、不重建、不覆盖 NAS 数据。
- OCI 现有账号库保持原样，与 NAS 账号库不同。OCI 的备份接收器保存不透明密文，不创建同名用户。

## 目标架构

```text
Android / iOS / macOS / Windows / 浏览器
                     │ HTTPS，同一主机名
                     ▼
      ledger-nas.985251.xyz（Cloudflare Tunnel）
                     │
                     ▼
      极空间 NAS neo-ledger 容器（唯一写入端）
                     │ SQLite 在线一致性快照
                     │ AES-256-GCM 加密后 HTTPS PUT
                     ▼
      ledger.985251.xyz/api/nas-backup（OCI 接收端）
                     │ 只保存密文与校验元数据
                     ▼
      OCI 本地持久数据库 + OCI 本地每日整机备份
```

### 参考 SafeVault 的同步模式

Neo Ledger 采用 SafeVault 部署中更简单的边界：一个 NAS 服务作为唯一权威端，手机、电脑和浏览器都访问同一个 HTTPS 服务与同一账本；不让每台设备各自保存一份需要互相合并的主账本，也不把 WebDAV 或 P2P 当作账本同步通道。SafeVault 的端侧加密记录格式不直接套用到 Neo Ledger：Neo Ledger 需要服务端对账本权限、余额与交易关系执行事务校验。可复用的是单一权威服务、明确的版本/摘要校验和 NAS 上行备份的运维方式。

OCI 只接收 NAS 主库生成的加密、带版本与 SHA-256 校验的快照。它不处理日常账本写入；故障恢复时先解密到隔离候选库，经检查后再由用户确认是否恢复。旧 OCI 账号和历史数据保持原状，不自动迁移或删除。参考实现：[SafeVault 同步代码](https://github.com/1510952971/safevault/blob/main/src/utils/sync.ts)、[SafeVault NAS 部署指南](https://github.com/1510952971/safevault/blob/main/docs/NAS_DEPLOY.md)。

`nas.985251.xyz` 已路由到 SafeVault，不能复用或覆盖。`ledger.985251.xyz` 保持 OCI 服务。独立入口 `ledger-nas.985251.xyz → http://192.168.5.134:3001` 已添加到现有 Cloudflare Tunnel；绕过本机 Clash 代理、直连 Cloudflare 边缘并验证 TLS 后，HTTPS health 检查返回 HTTP 200。经系统代理访问失败属于本机代理/DNS 路径问题，不能据此判定 Tunnel 故障。该独立入口会公开 NAS 登录页和 API，仍须维持应用自身认证与限流。

## 公网入口安全方案与启用门槛

Tunnel 会隐藏 NAS 的私网 IP、不需要路由器端口映射，并把流量带到 Cloudflare 边缘；它不会让公开主机名变成私有应用。`ledger-nas.985251.xyz` 的登录页与 API 已可从互联网访问，因此须持续维护以下防护：

| 风险 | 应对措施 | 当前状态 |
| --- | --- | --- |
| NAS 源站被直接扫描/暴露 | 只用 Cloudflare Tunnel 的出站连接；不要创建 NAS 公网 A/AAAA 记录，不做路由器端口转发；保留 `192.168.5.134` 私网地址。Tunnel 提供公开 hostname 时，Cloudflare 可在边缘应用 WAF/DDoS 能力。 | SafeVault 与 Neo Ledger 使用独立 hostname；绕过本机代理后的 NAS health 检查为 HTTP 200 |
| 登录密码猜测、撞库 | 应用当前按 IP 对登录限制 12 次/15 分钟、注册限制 5 次/15 分钟。Cloudflare Free 当前可建 1 条规则，但只支持按路径匹配且按 IP 计数，不能按主机名或 HTTP 方法限定；同一规则可能影响 OCI、NAS 与该域下其他服务，所以不能未经兼容性验证就套用。不要对原生客户端 API 盲目套浏览器 JavaScript Challenge。 | 应用限流已有；Cloudflare 免费区规则 0/1，因域名范围过宽暂不启用 |
| 未授权注册、邮件滥发 | 已注册用户登录账号面板后可针对一个目标邮箱生成一次性邀请码；码有效 7 天、单次使用、每用户每日最多 5 个。服务端先验证邀请与邮箱绑定，再允许发送注册邮件验证码；注册时在一个数据库批次中消费邀请并创建账号。错误/过期/已用码不发邮件。登录和找回密码不需要邀请。空数据库首账号只能由管理员配置的 24 小时 bootstrap 邀请创建。 | 已合并并部署 OCI；NAS 尚未更新 |
| 会话被盗/弱口令 | 使用唯一强密码；为主账号启用 Passkey 或 TOTP 二次验证，离线保存恢复码；不要共享管理员密码。 | 需在原 NAS 账号验收时配置/确认 |
| WAF 误伤同步/手机 API | 对登录、数据 API、Passkey、邮件验证码和更新下载路径做移动端与 Web 实测；Cloudflare Access 如拦截 API 则不启用全站 Access。任何规则先观察日志、再逐步阻断。 | 尚未验证 |
| OCI 源站被绕过 | 原生客户端只使用 HTTPS 域名；Cloudflare 的 OCI 源站地址不写入客户端。备份端点只收随机 bearer token 认证的 AES-GCM 密文；对 token 失效、请求大小和摘要做拒绝处理。 | OCI 接收器已部署；未授权请求被拒绝 |

**上线次序**：先确认邀请码和主账号 MFA 已在 NAS 生效；检查 Cloudflare 账户当前可用的 WAF/速率规则并验证 API 兼容性；再验收 NAS 原账号、备份和恢复演练后才能发布客户端。Cloudflare 文档说明 Tunnel 建立的是出站连接，无需公网 IP 或打开入站端口；速率限制可针对登录端点抑制暴力尝试，但规则命中/计数存在延迟，不能替代应用级限流。[Cloudflare Tunnel 文档](https://developers.cloudflare.com/tunnel/)、[Cloudflare WAF 速率限制文档](https://developers.cloudflare.com/waf/rate-limiting-rules/)。

## 备份协议

1. NAS 备份 sidecar 以只读方式挂载 NAS 的 `/app/.wrangler` 数据目录；没有 Docker socket、应用凭据或记账 API 写权限。
2. sidecar 必须先确认只读挂载中存在部署记录指定的 D1 数据库路径，再使用 SQLite 在线备份接口从只读源创建一致性快照（涵盖已提交 WAL 内容）；不直接复制正在使用的 SQLite 文件。快照落入受限权限的临时目录，然后执行 `integrity_check`，检查 schema、账号数和账本数。预期路径不存在、备份失败、完整性异常、无账号或超出大小限制时失败关闭，不上传；禁止猜库或生成空库。
3. 只打包数据库快照与非敏感 manifest，不打包 NAS `.env`、Resend 密钥、Token、SSH 密钥或无关配置。
4. sidecar 用独立恢复口令通过 scrypt 派生密钥，以 AES-256-GCM 加密；OCI 只收到密文。恢复口令不能只保存在 NAS 或 OCI，必须另存在用户控制的密码管理器/离线位置。
5. 上传使用独立的随机 bearer token；OCI 只接受配置好的 NAS 备份路径，校验 token、大小、摘要和加密封套版本。Token 不用于登录或记账，撤销时可单独更换。
6. OCI 仅保留最近 3 个成功快照。上传先写暂存记录，全部区块保存后才标记为可恢复；部分上传绝不覆盖最近的成功快照。带 Token 的状态接口返回最近成功时间和摘要。
7. NAS 本地也仅保留最近 3 个每日加密快照。OCI 保留不是区域/账号级异地复制，且占用 OCI 磁盘空间；需要监测剩余空间和最近成功时间。当前代码不发送主动告警，NAS/OCI 上线前应确认容器日志可见并建立每周人工检查。

## 恢复流程

恢复是受控的全量数据库替换，不是合并，也不自动发生：

1. 停止所有设备对 NAS 主站的写入；确认 OCI 最新可用快照时间及其摘要。
2. 用 NAS 已保存的 bearer token 从 OCI 下载密文；用用户独立恢复口令解密。
3. 在临时目录解包并验证 SQLite `integrity_check`、schema、用户数和账本数；不合格则停止。
4. 停止 NAS Neo Ledger 容器，先对当前 NAS `data` 目录做可读的停止态备份，并将原始目录保留为回滚材料。
5. 将已验收的候选数据库放回原数据库路径；保持 Compose 的 `/app/.wrangler` 持久卷映射完全不变。
6. 启动 NAS，检查健康、原账号登录、账本及账单读取；验证通过后恢复设备写入。验证失败则停写并用原目录回滚。
7. 在受控测试窗口用无财务影响的验收账号/账本做手机写入、电脑读取往返；确认两端请求的服务主机名均为 `ledger-nas.985251.xyz`。

任何恢复都必须由用户明确确认具体快照和替换范围。恢复前后的数据库和失败状态均需保留，不得因账号不可见而重新注册覆盖。

## 分阶段上线及门槛

| 阶段 | 工作 | 完成条件 |
| --- | --- | --- |
| A. 安全入口 | 明确注册策略、主账号 MFA、检查 Cloudflare WAF/速率限制能力并验证 API 兼容性 | 安全设置有记录、手机/Web 登录与 API 无误伤 |
| B. 隧道入口 | 核对独立 `ledger-nas.985251.xyz → http://192.168.5.134:3001` 路由，不改 SafeVault 或 OCI 当前入口 | HTTPS、应用健康和账号登录正常 |
| C. NAS 主站 | 更新 NAS `AUTH_PUBLIC_ORIGIN`、`NEO_ALLOWED_HOSTS`、`NEO_PRIMARY_ORIGIN`，保持原数据卷 | NAS 原账号和所有账本仍在；应用版本健康 |
| D. OCI 密文接收器 | 添加 token 校验、暂存/提交、SHA-256、最近 3 份保留与 no-store 下载 | 错 token、超限、坏摘要、部分上传均失败关闭 |
| E. 自动备份 | NAS sidecar 启动后立即备份，此后每 24 小时上传；备份状态脱敏显示 | 连续至少 3 次成功，OCI 最新摘要与 NAS 发送摘要一致 |
| F. 恢复演练 | 下载 OCI 快照到隔离目录并解密校验；在隔离 NAS 数据目录/端口恢复 | 账号、账本、表关系和样本流水读回；不触碰主数据 |
| G. 客户端统一入口 | 原生客户端默认地址切到 NAS；电脑网页使用相同 HTTPS 地址 | 手机写入、电脑读取，反向读写同一记录；旧缓存仍按 origin 隔离 |

## 当前现场状态（2026-11-25 复核）

- 用户设定的是“NAS 唯一主数据、OCI 异地备份与恢复”。这里的“双向”仅指 NAS→OCI 备份和经确认后的 OCI→NAS 灾难恢复；不是两套数据库同时接受写入的实时双主复制。并行写入会造成不可安全自动合并的账本分叉。
- 邀请制已合并到主分支 `68bd51a`，并已部署到 OCI。OCI 已有账户状态未被替换。OCI 主站仍与 NAS 使用独立数据库。
- OCI `/api/nas-backup?status=1` 已用当前备份 Token 验证返回 HTTP 200，结果为 `latest: null`。此前 401 的根因是通用会话代理先于 Bearer Token 路由拦截；修复已合并并部署。当前 OCI 容器健康，备份接收器尚未收到任何 NAS 快照。
- Cloudflare Tunnel `zspace-nas-985251` 同时保留 SafeVault 路由，并新增 Neo Ledger 独立路由 `ledger-nas.985251.xyz → http://192.168.5.134:3001`。本机默认代理对该主机名访问失败；绕过代理并直连 Cloudflare 边缘后，`/api/health` 返回 HTTP 200、`status: ok`。因此 Tunnel 和 NAS 应用入口已连通，经代理浏览器失败不等于公网入口故障。
- 用户已确认目标为手机、电脑共用 NAS 主账本，并采用 NAS→OCI 加密快照；实时双向复制不在方案内。NAS 主账本数据库位于 `/SATA-1-4T/Docker/neo-ledger/data/state/v3/d1/miniflare-D1DatabaseObject/faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`（约 852 KB）；同目录存在 SQLite 辅助文件，严禁直接复制主库文件。NAS 主服务的 `./data:/app/.wrangler` 数据挂载保持原样。活动 sidecar 仍使用 `diagnostic-20261124` 镜像并将数据挂载到 `/source:ro`，与正式备份程序预期的 `/app/.wrangler` 不一致；旧日志显示未识别到业务数据库且尝试打开 D1 文件失败。OCI 仍无加密快照，主容器和数据卷未改动。
- 2026-11-25 在极空间 `SATA-1-4T` 上新建了一条未锁定的手工文件系统快照“Neo Ledger 部署前保护点 2026-11-25”；未启用自动快照。UI 显示快照数量 1/256、最近快照“昨天 23:29”。2026-11-26 已通过文件快照浏览器进入 `Docker/neo-ledger/data/state/v3/d1/miniflare-D1DatabaseObject/`，确认业务数据库 `faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`（852 KB）存在；快照根目录还能看到 `docker-compose.yml` 与 `.neo-ledger-backup.env`。这证明快照包含数据库文件和相关配置项并可浏览，但尚未做文件恢复或 SQLite 完整性/账号账本核验，也不是 OCI 异地副本。
- NAS sidecar 已启动，但仍运行 `diagnostic-20261124` 镜像，重复失败且没有产生 OCI 备份。日志显示旧程序在只读挂载中扫描多份 D1/Wrangler SQLite 文件，误把运行时元数据库列为候选；预期 D1 文件因 SQLite 无法打开而被拒绝。OCI 接收器状态此前为 `latest: null`，需在下一次部署前重新读取；NAS→OCI 加密备份和 OCI→NAS 隔离恢复演练均未完成。
- 2026-11-26 发现此前尝试在 Linux 镜像中安装 Wrangler 持续约 10 分钟无输出；已取消该构建，未生成或上传镜像。为减少非必要依赖，sidecar 改用 SQLite 在线 `.backup` 从已知的 D1 SQLite 数据库生成一致性快照，再校验完整性、账号与账本。Linux/amd64 Docker 镜像已在本机成功构建，并打包到 `release-artifacts/nas-upload/neo-ledger-backup-agent-nas-primary-20261126-amd64.tar`；独立 sidecar Compose 配置也已准备。Node 语法、diff 空白检查和镜像平台检查通过，但尚未在 NAS 或真实数据库副本上验证，不能据此宣称备份成功。NAS 文件系统快照里的数据库文件仍未经过 SQLite 完整性、账号账本数量及恢复验证；未触碰 NAS 主容器、数据库或 WAL/SHM，未清理历史试验材料。由于当前通过电脑端 UI 只能浏览 NAS 文件快照，且 NAS 与电脑不在同一局域网，下一步需要先用 NAS 文件快照功能把数据库恢复/复制到独立临时目录（不要覆盖现有 `data`），再验证此副本；确认副本后再上传并启动独立 sidecar。
- 当前本地工作树仍包含大量未提交修改/删除，涵盖客户端、服务端、NAS 备份代理及旧 WebDAV/P2P 代码退出；本次未运行测试、构建或发布，也未推送 GitHub。`deploy/nas/package-upload.sh` 使用 `git archive HEAD`，直接运行会打包旧提交而不是这些工作区修改；整理、审阅并验证变更前不要发布或部署。
- Cloudflare `985251.xyz` 为 Free 计划，速率限制规则仍为 0/1；Free 规则无法按 Host 限定，暂不新增可能连带影响 OCI 与 SafeVault 的区域规则。NAS 登录页/API 已可通过独立公开 hostname 访问；应用认证、邀请码和服务端限流仍是当前入口的必要防护。
- 工作区中的原生移动/桌面客户端默认地址已改为 `https://ledger-nas.985251.xyz`；已保存 OCI origin 的会话、离线队列和缓存仍按旧 origin 隔离。客户端改动尚未构建或发布。手机和电脑是否读写同一 NAS 账本，仍须在原账号和恢复保护确认后，用验收记录双向读回验证。
- 2026-11-28 重新核对 NAS 文件快照：界面只列出一条 2026-11-25 23:29 的“Neo Ledger 部署前保护点”，但从该快照打开个人空间和团队空间都显示 0 个文件；整卷“重启并还原”会影响多个存储区并重启 NAS，因此没有执行。此前记录的“快照浏览器已看到 D1 数据库、Compose 和备份环境文件”与本次界面结果矛盾，不能据此把该快照视为已验证恢复点。NAS `backup/restore-check-20261126` 里的 852 KB SQLite 候选副本通过 `integrity_check`，但账号数为 0、账本数为 3、schema 为 41；它不满足正式备份代理的非空账号门槛，也不能证明是当前 NAS 主库的有效恢复副本。保留该文件和快照，不覆盖、不删除。当前还没有可验证的非空账号主库候选，故不得上传 OCI 或部署会自动生成并保留备份的 sidecar。
- 2026-11-28 只读复核 OCI：主机 `/` 为 30 GB、已用 22 GB、可用 8.4 GB（72%）；Docker 报告镜像 7.417 GB（其中可回收 3.263 GB）、构建缓存 3.698 GB（其中可回收 1.654 GB）。这些镜像和缓存没有做清理，避免误删未完成或回滚材料。OCI NAS 备份接收器再次返回 `latest: null`，确认没有可供恢复的 NAS 快照。当前没有扩容或新增 OCI 云资源；OCI Always Free 块存储总额度为 200 GB（启动卷和数据卷合计），但需以控制台中本租户/本区域实际分配和计费标签为准；在确认 NAS 有效数据库快照前不新增持久化备份数据。

## 历史现场状态（2026-11-21）

- 已证实 Cloudflare Tunnel `zspace-nas-985251` 健康，现有唯一路由是 `nas.985251.xyz → http://192.168.5.134:18088`，该主机名目前显示 SafeVault。
- Cloudflare DNS 中 `ledger.985251.xyz` 仍指向 OCI `164.152.107.32`；必须保留。
- NAS Neo Ledger Docker 项目之前实测使用 `3001:3000`，持久数据目录为 `/SATA-1-4T/Docker/neo-ledger/data`。Cloudflare Tunnel 回源应使用 NAS 主机端口 `192.168.5.134:3001`；添加新路由前仍需健康探测确认。
- 仓库当时加入了 OCI 密文接收 API、NAS 只读 SQLite 加密 sidecar、状态查询与独立恢复候选生成；这些组件的当前部署状态以 2026-11-23 复核记录为准。
- 只有阶段 A–F 全部验收后，才能把原生客户端默认服务切到 NAS。期间 OCI 地址和 NAS 数据目录都保持不动。

## 永久安全规则

- NAS 是唯一写入主库；OCI 备份接收器永不向 NAS 推送、自动合并或自动覆盖业务数据。
- 每次 NAS 更新前验证停止态本地备份，确认 `/app/.wrangler` 原路径，再更新；更新后验证原账号和账本。
- 每次恢复前保留 NAS 当前数据、OCI 原密文和恢复候选；解密、摘要、SQLite 完整性或账号/账本检查任一失败即中止。
- 不在 Git、普通源码包、日志、浏览器 URL 或聊天中保存 bearer token、恢复口令和账单数据。

## 2026-11-28 后续核验

- 极空间 `/SATA-1-4T` 快照“Neo Ledger 备份代理部署前保护点 2026-11-28”已锁定，快照浏览器可见。快照中找到活动 D1 路径下的 `faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`（852 KB，快照文件时间 2026-11-27 23:35），并复制到新的隔离候选目录 `backup/restore-check-20261128-snapshot/`；没有覆盖主数据库或旧候选。SQLite 只读检查 `integrity_check` 返回 `ok`，但 `app_users=0`、`app_identities=0`、`ledgers=3`。因此该文件不能证明包含当前 NAS 登录账号，必须保持为隔离候选，不能上传成可恢复 OCI 快照，也不能用于覆盖/恢复。
- 同一快照可见根目录 `docker-compose.yml`（717 B，2026-11-23 21:52）和 `.neo-ledger-backup.env`（209 B，2026-11-23 00:37）；只确认文件存在与元数据，未读取或输出密钥内容。它们是旧于本次侧车配置的快照项，尚未证明等于当前有效 Compose 与运行环境。若部署前无法将当前 Compose、挂载和所需非 Git 密钥配置另行备份并核对，仍不得修改运行配置。
- 正式镜像 `neo-ledger-backup-agent-nas-primary-20261126-amd64.tar`（本地 SHA-256 `ebb89a11fe3884db05169f4036399ec9035e76e6afd24118ce1d4f113924d0c6`）与独立 Compose 配置已上传到 `/SATA-1-4T/Docker/neo-ledger/backup-agent-stack/`；极空间任务中心显示 TAR `80.6MB/80.6MB`、Compose `534B/534B` 均完成。镜像尚未导入或启动。正式 sidecar 来自本机自建镜像；导入/运行前仍须在该动作时确认。
- 由于候选库完整性虽通过但不含用户身份记录，备份代理按设计应失败关闭。当前没有启动它，也没有向 OCI 上传密文。OCI 接收器仍为 `latest: null`。接下来应先查明用户实际登录后端及权威身份/账本数据库为何与 NAS D1 候选不符，再对确认的同一来源建立只读、一致性、账户非空的隔离恢复副本；在此之前不进行任何数据库切换或客户端更新。

## 2026-11-28 后续只读核查（NAS Compose）

- 极空间文件管理器在已上传的 `neo-ledger-nas-source-1.5.0-63c1eb2` 源码目录中找到两份 Compose：`deploy/nas/compose.yml`（393 B）和 `deploy/oci/compose.yml`（433 B）。只读打开 NAS 文件确认它使用 `3000:3000`、`../../data:/app/.wrangler`。这与此前现场记录的活动容器端口映射 `3001:3000` 不同，因此该上传源码配置不能当作活动 Compose 或实际数据卷证据。NAS Docker 的 Compose 页面仍显示没有项目；运行容器的详情/导出配置被界面提示不支持项目容器操作。本轮没有保存或修改 NAS 文件，也没有得到运行中容器的有效 Compose 或实际挂载结果。
- 仓库内 NAS Compose 描述 `../../data:/app/.wrangler`，部署 README 记录期望路径为 `/SATA-1-4T/Docker/neo-ledger/data`，但上传源码副本不是运行配置的证据。Docker UI 也未给出 `neo-ledger-nas` 容器的实际 Mounts，因此不能据此确认账本数据库真实路径；根据数据安全规则，不导入/启动任何代理、不重建主容器、不更新配置或代码。
- 下一步保持只读：在极空间 Docker 中找到 `neo-ledger-nas` 的容器详情/项目配置入口，取得有效 Compose 与容器 Mounts；若 UI 继续拒绝，则由用户在 NAS 本机 Docker 项目页查看并截图这两项，或提供不含密钥的 SSH 只读命令输出。获得挂载证据后再把该绝对宿主机目录与 `data` 候选 SQLite 路径逐一对应，并在隔离副本里验证数据库中包含当前 NAS 账号与账本。只有存在已验证的非空数据库恢复点、配置备份已核验后，才继续启动备份代理。

## 2026-11-30 极空间 Docker 只读复核

- 用户提供并打开了 NAS Docker 项目 `neo-ledger` 的 Compose 配置。项目详情显示存储位置 `/SATA-1-4T/Docker/neo-ledger`；有效 Compose 配置包含 `3001:3000`、`./data:/app/.wrangler` 和 `./backup:/app/backup`。通过“查询路径”只读定位到项目目录下确有 `data` 文件夹，并复制其 NAS 路径；预期数据目录为 `/SATA-1-4T/Docker/neo-ledger/data`。此证据确认项目 Compose 的相对路径与目录存在，但 Docker 容器详情仍未提供运行时 `Mounts`，故尚未把它记为实际容器挂载的独立核验。
- Docker 项目列表显示 `neo-ledger-backup-agent` 运行中。容器详情确认仍使用旧镜像 `neo-ledger-backup-agent:diagnostic-20261124`，已运行 5 天；日志反复报告无法打开上述 D1 SQLite 文件，识别到账本数据库候选为 0，并拒绝上传。未见备份成功日志。本轮未停止或重建该容器，未读取/修改数据库或配置，未清理文件。
- 因此 NAS→OCI 仍没有可验证密文备份，OCI→NAS 隔离恢复演练也未完成。下一步需只读核对该旧 sidecar 的 Compose 挂载和容器实际挂载，以定位 `unable to open database file (14)` 的原因；在权威数据库含当前账号且恢复点经校验之前，不得启动正式上传流程或改动主应用/数据卷。
- 随后在该 sidecar 的活动 Compose 页面确认源卷解析为 `/tmp/zfsv3/sata11/18679559691/data/Docker/neo-ledger/data:/source:ro`；其 host path 与主项目的存储根及 `./data` 相符，容器详情仍显示诊断镜像。这样已排除“sidecar 指向另一个 NAS 目录”这一明显配置错误，但尚未取得 Docker 运行时 `Mounts` 元数据，也未判明 SQLite 打不开的权限或文件格式原因。没有保存或重建 Compose。
- 2026-11-30 再从 NAS 容器终端做只读核验：主应用容器的 `mount` 显示 `/app/.wrangler` 来自 NAS 的 `zfuse.zfsv3` 挂载；sidecar 的 `/source/state/v3/d1/miniflare-D1DatabaseObject/` 可列出与主应用相同的 `faaf2b...05fb.sqlite`（872,448 B，root:root，权限 `0644`），确认 sidecar 的只读源目录里文件确实可见。sidecar 内 SQLite 3.40.1 可运行，简单内存查询 `select 1` 返回 1；但对该 NAS SQLite 文件执行 `sqlite3 -readonly ... 'PRAGMA integrity_check;'` 明确返回 `Error: in prepare, unable to open database file (14)`。因此故障已收窄到 SQLite 无法通过当前 NAS/FUSE 只读挂载打开该文件；它不是单纯“文件不存在”或明显的 Unix 读权限问题。尚未证明是 ZFS FUSE 的锁/打开语义、只读模式限制还是数据库文件状态问题。未查询或导出财务记录，未改数据库/Compose/容器，也没有成功备份或 OCI 上传证据。下一步应先针对一个独立、已验证副本测试 SQLite 打开与在线备份；不可在活动数据库目录创建临时文件、删改 WAL/SHM、重启或重建容器来试错。只有正式代理能对经确认含当前账号的来源成功生成完整性通过的加密快照并由 OCI 状态确认后，才继续灾备恢复演练。
- 2026-11-30 在 sidecar 容器的易失 `/tmp` 创建了一个诊断用原始文件副本（不是备份、不在 NAS 持久目录或 OCI），并核对 NAS 源文件与副本 SHA-256 完全一致：`230349d2a587db983c9ff4c8870a2d60f57d09ebcc4ac7ea06f9b6daa37f3985`。SQLite 对这个副本可正常打开，`integrity_check=ok`；只读计数为 `app_users=0`、`app_identities=0`、`ledgers=3`。因此 `SQLITE_CANTOPEN` 是直接从该 NAS/FUSE 挂载打开时出现的；而即使复制到本地临时目录绕过打开错误，这一数据库仍不包含任何账号/身份记录，不能作为当前 NAS 登录身份的恢复点或上传 OCI。`find /source -type f -name '*.sqlite'` 只发现一份应用 D1 数据库（另有 Miniflare metadata 和 observability 数据库），没有找到第二份明显的 Neo Ledger D1 主库。数据库副本的完整性检查和表计数不读取/输出财务记录；副本仍只是一次非一致性保证的诊断产物，绝不据此宣称已创建备份。
- 本地部署代码 `scripts/run-container.mjs` 将 Wrangler `--persist-to` 指向 `/app/.wrangler/state`，与代理配置中的 `state/v3/d1/...` 相对路径相符；NAS Compose 将 `./data` 挂到 `/app/.wrangler`。因此仓库代码约定、NAS Compose 路径和 sidecar 源路径彼此一致，但这仍不能证明当前正在运行的镜像二进制/绑定配置与工作区代码完全相同。只读访问 `https://ledger-nas.985251.xyz/api/app-update/health` 返回应用的 `unauthorized` JSON（请求被认证中间件拦截），未取得版本/健康信息，也未调用可能初始化数据库的 `/api/health`。
- 关键数据差异尚未解释：用户此前确认 NAS 注册的账号可在手机登录，但当前 NAS 项目持久挂载中可见的唯一 D1 主库里账号计数为 0。必须确认该 NAS 账号注册/登录时实际访问的 HTTPS hostname 与当前 NAS 项目对应关系，并查明运行应用的有效数据库绑定是否确实指向这个挂载；不得重新注册账号、导入旧账本、切换数据库或向 OCI 上传这份空身份库。NAS→OCI 备份与 OCI→NAS 隔离恢复演练仍未完成。

## 2026-11-30 登录后端地址追踪

- `POST /api/auth` 在收到请求后直接对当前实例 `getDbBinding()` 执行注册或登录；它不会根据 `NEO_PRIMARY_ORIGIN` 把请求代理到另一台数据库。因此页面实际请求 hostname 才决定账号写入哪套数据库。`NEO_PRIMARY_ORIGIN` 仅用于登录面板提示哪个地址是主服务。
- NAS Docker 项目截图中可见的 Compose 环境变量没有 `AUTH_PUBLIC_ORIGIN` 与 `NEO_PRIMARY_ORIGIN`。若活动配置中确实缺省，代码将把当前请求地址作为 `serviceOrigin`，但将 `https://ledger.985251.xyz`（OCI）作为 `primaryOrigin`，面板会把 NAS 显示成与手机主服务分离，并提示前往 OCI。NAS 示例配置正确值为 `https://ledger-nas.985251.xyz`。此缺省值可解释登录面板的错误/混淆提示，但本身不会使 NAS 请求访问 OCI。
- 用户提供的 2026-11-21 手机登录页截图明确显示“登录地址为 `ledger.985251.xyz`”。因此该次手机登录连接的是 OCI，而非 NAS；这与后来用户认为账号是在 NAS 注册的说法存在事实冲突，当前不应按同用户名推定账号归属。Flutter 源代码中更新了 NAS 默认值但未构建/发布，不能覆盖手机界面当时显示的直接证据。Android companion 的旧 OCI 端点需重新配置到 NAS，但必须先解决主数据恢复与同源切换顺序。
- 失败的桌面登录请求尚无其实际 hostname 证据。NAS 可见 D1 库用户数为 0，OCI 接收端没有 NAS 快照；也未证明活动 NAS worker 的 D1 binding 指向已检查文件。当前手机登录页已直接显示 OCI 入口，当前 Chrome 已打开 OCI 页面；若桌面登录的 hostname 也是 OCI，失败原因就不能再归结为“它连到了 NAS 空库”，应另查凭据/认证错误；若为 `ledger-nas.985251.xyz`，则该空身份库可以解释账号不存在。只需要读取失败登录页显示的服务主机名，不采集密码、cookie、验证码或财务数据。即便两端主机相同，仍需核实容器运行时 DB binding 和非空账号库。
- 2026-11-30 通过当前电脑 Chrome 的可见标签核实，已打开的“小确幸财务舱”标签 URL 为 `https://ledger.985251.xyz/`，页面显示已登录账号 `1510952971@qq.com`。这证明该 Chrome 标签当前使用 OCI 入口；不能单独证明此前失败的桌面登录弹窗或手机安装版也使用该入口，但足以说明这台电脑上至少存在 OCI 会话。下次继续先核对失败弹窗所属应用/窗口的服务地址，再核对手机应用的服务器地址，不根据用户名相同推断账号库相同。
- 2026-11-30 在 NAS 的 `neo-ledger-nas` 主应用容器内只读查看进程环境和挂载：`DEPLOYMENT_MODE=self_hosted`；`AUTH_PUBLIC_ORIGIN`、`NEO_PRIMARY_ORIGIN`、`NEO_ALLOWED_HOSTS` 均未设置。`/app/.wrangler` 确实挂载于 `zfsv3` NAS 文件系统，容器内唯一应用 D1 文件仍是 `faaf2b...05fb.sqlite`（872,448 B），与先前 sidecar 可见的路径一致。主应用镜像没有 `sqlite3` 命令，未安装工具，也未在活动容器直接查询数据库；先前 sidecar 易失副本的 0 用户计数仍是数据库账号内容的唯一读取证据。NAS 运行时缺失公开/主服务 origin 配置已从源码推测升级为实测事实；在缺少经过验证的账号非空备份时，不修改 Compose、重启或重建容器。
- 同日核对 Git tag `native-v1.5.3`：已发布源码默认登录/记账地址为 `https://ledger.985251.xyz`（OCI）。工作区里改为 NAS 默认、区分 OCI 更新下载地址并按服务隔离迁移本地会话的客户端修改尚未构建或发布。手机登录页截图直接显示 OCI hostname，与该 tag 默认值相符。
- 2026-11-30 在备份代理终端再次只读打开 NAS 活动 D1 源文件，SQLite 3.40.1 可用 URI `?immutable=1` 成功读取（不创建锁/WAL 文件）：`PRAGMA integrity_check=ok`；表计数为 `app_users=0`、`app_identities=0`、`ledgers=3`、`transactions=1`、`app_meta=2`。这与先前对易失副本的计数一致，且证明 FUSE 目录中的该文件可被 immutable 只读打开；它仍不是经过一致性备份流程验证的恢复点，且不含账号身份。未查看具体账本或交易内容；没有生成持久副本、调用 `.backup`、上传 OCI 或改动运行服务。活动 backup-agent 使用的旧版 SQLite 调用仍直接打开 FUSE 文件并失败；后续若改造代理，应先在隔离副本验证 immutable 源打开及一致性/并发行为，再做版本化部署，并且仍须因用户数为 0 而拒绝上传。
- 在获得上述证据及可验证的原 NAS 账号数据库恢复点前，不重试可能改变状态的注册流程、不创建替代账号、不重建/重启 NAS 服务、不切换 DB binding、不发布指向 NAS 的客户端，也不启动 OCI 上传 sidecar。
- 继续只读核查 NAS：活动 sidecar 的 `/source`（NAS 数据卷只读挂载）显示总量 3.7 TB、已用 2.9 TB、可用 790 GB（79%）；其 `/backup` 映射到 NAS 的 `backup/nas-to-oci`，当前文件清单为空。这里的 790 GB 是该挂载报告值，不代表其它卷或 NAS 总空间情况；当前容量足够容纳小型隔离诊断文件，但并未因此创建文件。
- 文件快照应用显示 SATA-1-4T 有 2 条手工快照（2026-11-25 与 2026-11-28），自动快照未开启、保留规则为不自动删除。选中快照时可见数据库 SQLite 文件约 852 KB；快照菜单只有“还原/编辑/删除”，没有可确认写入独立隔离目录的复制选项。未执行“还原”或“删除”，也未生成持久候选副本。备份代理 `/backup` 为空与其旧诊断镜像相符；OCI 状态仍无 NAS 快照。
- 因 NAS 在线库的只读计数为 0 用户、0 身份、3 账本、1 交易，而用户手机登录页直接显示 OCI hostname，最可能的当前事实是可用账号仍在 OCI、NAS 上的 3 个账本为测试/遗留数据；但在未核对桌面失败页 hostname 前，不把该推断当成定论。另需在 NAS 管理界面找到“复制到隔离文件夹”或通过经授权的文件传输将旧快照文件复制到既有 `backup/restore-check-*` 候选路径；先核对目标路径不存在及容量，再只读运行完整性/表计数。禁止点击快照“还原”，禁止把空身份库当作 NAS 主数据，禁止清理任何恢复候选。
- 2026-11-30 在极空间“个人空间快照浏览”中确认已切换到 2026-11-25 手工快照（URL 快照 epoch `1795620557.996922435`），并只读逐层浏览 `个人空间/Docker/neo-ledger/data/state/v3/d1/miniflare-D1DatabaseObject/`。其中有 `faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`，快照文件记录为 852 KB、修改时间 2026-11-25 23:28；同目录还看到 `metadata.sqlite-shm`、`metadata.sqlite`、`metadata.sqlite-wal`。浏览器没有显示可用的复制/导出操作菜单，故未复制、未还原，也未读取这份快照库的用户/账本表。它是可识别的历史候选，但尚非经过 SQLite 完整性与账号核验的恢复点。
- 2026-11-30 随后通过极空间快照浏览器将上述历史 D1 文件复制到主项目的隔离目录 `/SATA-1-4T/Docker/neo-ledger/backup/restore-check-20261125-snapshot/`，未覆盖已有文件或活动 `data`。经运行中的 NAS 应用容器以 Node `node:sqlite` 的 `readOnly:true` 打开该隔离副本，只读取完整性和表计数：`integrity_check=ok`、`app_users=0`、`app_identities=0`、`ledgers=3`、`transactions=1`、`app_meta=2`。文件大小 872,448 B，副本可读且结构完整，但没有任何用户/身份，不能作为当前手机账号恢复点或 OCI 备份源。此结果与活动 NAS 数据库的计数一致；历史快照不能解决 NAS 账号库来源不明的问题。隔离副本保留待进一步确认，不删除、不恢复、不上传。检查命令在容器中只读执行，没有读取交易内容，也没有改动活动库、Compose、容器或 OCI。
- 2026-11-30 继续以 SQLite immutable URI 只读核对已有 `backup/restore-check-20261126/` 和 `backup/restore-check-20261128-snapshot/` 中的两份 872,448 B 候选库：两份均 `integrity_check=ok`，且分别均为 `app_users=0`、`app_identities=0`、`ledgers=3`、`transactions=1`。因此已检查的 11-25、11-26、11-28 三个 NAS 候选都不是包含登录账号身份的恢复点。11-25 候选在先前 Node `readOnly:true` 核验后出现 0 B 的 `-wal` 与 32,768 B 的 `-shm` 辅助文件；保留它们，不清理。只读计数未读取交易内容，也未改动活动库、Compose、容器或 OCI。NAS 账号真实来源仍未确认，NAS→OCI 有效备份与隔离恢复演练仍未完成。
- 2026-11-30 客户端安全复核发现，待发布 Flutter 改动此前会把任何已保存 OCI 服务器地址自动迁移到 NAS 默认地址并因此丢弃旧 origin 会话 Cookie。鉴于 NAS 库当前没有账户身份，这会造成更新后登录失败并让用户误以为数据丢失。已在未发布工作区修正：新安装继续默认 NAS；已有安装只自动迁移 localhost 开发地址，其余已保存服务器（包括 OCI 与旧生产域名）保留原值和匹配 origin 的会话，只有用户从连接设置主动改地址时才切换；OCI 检测提示也改为说明两库独立及切换前的核验条件。未构建、未发布、未清理本地队列或缓存，也未触碰任何服务器数据。应在发布前按要求评审并验证此改动；此修正不能替代 NAS 账号数据恢复与跨设备同库读写验收。
- 2026-11-30 用户最新手机设置截图显示 `Neo Ledger 服务地址=https://ledger.985251.xyz`，状态为已登录、当前账本“日常生活账本”。这确认手机当前流量落在 OCI 域名，而不是 NAS Tunnel 域名。随后通过已授权 OCI SSH 账户只读检查 `/opt/apps/neo-ledger/backup`：根盘 30 GB、使用 22 GB、可用 8.4 GB（72%）；目录内最近 3 个自动备份分别约 84.8 MB、86.5 MB、89.1 MB。三份 `.tar.gz` 的 SHA-256 sidecar 均校验通过，`gzip -t` 全部通过；最新归档包含应用 D1 SQLite 及同次归档中的 WAL/SHM、`.env` 与 `backup.sh`。只将最新归档中的这组 SQLite 文件临时解到 `/dev/shm`，在退出时删除本次临时副本；Python SQLite 只读 `integrity_check=ok`，计数 `app_users=1`、`app_identities=0`、`ledgers=1`、`transactions=0`。未读取邮箱、账单内容或密钥；未修改/重启 OCI、NAS、备份、隧道或客户端，也未清理三份现存备份。此恢复点通过归档校验与数据库结构检查，但尚未做真实隔离恢复演练，且尚未按用户账号标识逐一匹配。因此目前可确定的事实是 OCI 备份含一个用户记录、NAS 当前库没有用户记录，不能把 OCI 备份自动恢复到 NAS，也不能宣称两端已互通。
- 2026-11-30 用户确认仅把 OCI `neo-ledger-20261129T193559Z.tar.gz` 里的 D1 SQLite 主文件及同一归档配套 WAL/SHM 传到 NAS 隔离候选目录 `/SATA-1-4T/Docker/neo-ledger/backup/restore-candidate-oci-20261129/`，排除 `.env`/密钥，不覆盖活动 `data`，不启动候选实例。传输前本机受限临时目录中的源文件哈希：DB `760abcd650540b2901bd0420622dc33958d620750f1f60d95917bbab38805f79`，WAL `820215084bf215c9f081ead2ef3b76a5c70fac6e90677cb4e34daa6b646f4966`，重新从该归档提取的 SHM `5538cefae68c4dd41ffceeb3e820e932ba29248ebf978a48c9c44a2fa2ac1306`；文件大小依次为 880,640、32,992、32,768 字节。上传前对 DB/WAL/SHM 组合的本机只读 SQLite 核验为 `integrity_check=ok`、`app_users=1`、`app_identities=0`、`ledgers=1`、`transactions=0`，没有读取业务记录内容。极空间上传任务中心显示三个文件均 `1/1 已完成`；目标目录列出恰好三个预期文件，界面显示约 860 KB、32.2 KB、32 KB。目标端尚未取得 SHA-256 并复做 SQLite 完整性核验，因此本次完成的是隔离候选文件传输，不等于 NAS 恢复演练、切换或跨设备同步验收。候选文件保留；NAS 活动库、Compose、容器和 OCI 均未改动，候选服务未启动。本机临时暂存已删除；之后需在 NAS 候选副本上完成哈希/SQLite 核验，OCI 原始归档仍保留。
- 2026-11-30 对上一条传输记录补做 NAS 目标端只读核验（本项更新“目标端尚未取得哈希/核验”的待办）：在运行中的 `neo-ledger-nas` 容器内确认 `/app/backup` 挂载于 NAS ZFS 文件系统，隔离目录 `/app/backup/restore-candidate-oci-20261129/` 存在。三个候选文件目标端 SHA-256 与归档源逐一完全一致：SQLite `760abcd650540b2901bd0420622dc33958d620750f1f60d95917bbab38805f79`（880,640 B）、WAL `820215084bf215c9f081ead2ef3b76a5c70fac6e90677cb4e34daa6b646f4966`（32,992 B）、SHM `5538cefae68c4dd41ffceeb3e820e932ba29248ebf978a48c9c44a2fa2ac1306`（32,768 B）。为避免 SQLite 检查写动 NAS 上传文件，将三文件复制到应用容器 `/tmp/nl-candidate-check/` 后以只读 SQLite URI 核验该副本：`integrity_check=ok`，计数 `app_users=1`、`app_identities=0`、`ledgers=1`、`transactions=0`。临时校验副本仍位于主应用容器的 `/tmp/nl-candidate-check/`，不在持久卷或恢复目录中；NAS 源候选文件保持原样。未查看具体账号标识、流水内容、密钥或 `.env`；未改动候选源文件、NAS 活动数据库、Compose、容器配置或 OCI，候选服务未启动。核验只证明传输完整、SQLite 结构有效，不证明该用户就是用户手机的账号，也不构成恢复演练、NAS↔OCI 业务同步或同库读写验收；在隔离实例完成账号匹配与恢复流程验证前，仍不得覆盖 NAS 活动数据或发布 NAS 为统一客户端入口。
- 2026-11-30 继续隔离恢复演练：将 OCI 候选 SQLite/WAL/SHM 复制到主应用容器 `/tmp/nl-candidate-runtime/`，没有挂载或改写 NAS 活动数据库。只在容器内 `127.0.0.1:3300` 尝试启动现有镜像 `1.1.0` 的 Wrangler 本地实例；`/api/health` 返回 HTTP 503，健康 JSON 为 `database=failed`、`schema=failed`、`configuration=ok`。独立只读查询确认候选文件的 `app_meta.schema_version=6`；工作区当前 `db/index.ts` 目标 schema 为 42，但该工作区代码未部署到候选实例，不能据此归因于版本迁移失败。第一次探测使用镜像内 `dist/server/wrangler.json` 的占位 D1 `database_id=00000000-0000-4000-8000-000000000000`，尚未证明 Wrangler 将该绑定映射到候选文件，因此 503 可能来自候选副本未被绑定，根因未定；不能把这次结果当成恢复失败或成功。已停止该临时 Wrangler 进程，`ps` 未再显示 Wrangler 进程；Docker UI 仍显示主 `neo-ledger-nas` 运行中。候选源文件、两个 `/tmp` 诊断副本与 Wrangler 日志均保留，因诊断结果尚未闭环而不清理；没有读出账号标识/流水、写入 OCI、改变公网路由、活动 Compose、活动数据库或主容器。下一步应先离线核实本地 D1 文件名与绑定 ID/`--persist-to` 的对应规则，再以明确指向该候选副本的临时配置重做单实例检查；只有候选实例明确读到当前账号记录、健康检查通过且隔离恢复链路完整后，才可讨论 NAS 数据恢复。当前不具备恢复或跨设备同库写验收条件。
- 2026-11-30 随后复核上面的隔离运行探测：临时 `--persist-to` 目录内确有与 NAS 本地 D1 一致命名的 `faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`（880,640 B），Wrangler 日志将 `env.DB` 识别为 `site-creator-d1`；因此不能再仅以配置中的占位 UUID 断言它没有读候选文件。候选原文件仍为 SHA-256 `760abcd650540b2901bd0420622dc33958d620750f1f60d95917bbab38805f79`，未变；运行副本 SHA-256 为 `1ed94a97d08bdb2cd81cd9457bd976faba357866d86a2f6736bf5be41d23a51f`，仍为 schema 6，差异可能来自 SQLite 处理随库复制的 WAL，但尚未验证差异细节。结合 health JSON，只能确认隔离构建返回数据库/schema 未就绪、配置检查通过；无法从被捕获异常的健康路由确定是 schema 不兼容、迁移异常还是其他数据库错误。上一条关于“候选未绑定”的可能性应视为未证实假设，真实原因仍未定位。没有向候选源写入或恢复到活动库；下一步应在另一个新鲜、可丢弃的副本上开启针对迁移的诊断日志/只读迁移前后核对，并保留原 OCI 归档及 NAS 候选源不变。
- 2026-11-30 修正上一条版本判断：之前查询候选主 SQLite 文件时忽略其配套 WAL，得到的 schema 6 不是一致性快照的有效版本。对原始候选 SQLite 使用普通只读 SQLite URI（会读取同目录 WAL）复核，实际有效 `app_meta.schema_version=42`，与隔离 Wrangler 临时 D1 文件通过同一只读查询读到的 42 相同；低敏计数仍为 `app_users=1`、`app_identities=0`、`ledgers=1`、`transactions=0`，候选 WAL 为 32,992 B。`wrangler d1 execute --local` 日志显示数据库绑定 `site-creator-d1`、本地占位 ID `00000000-0000-4000-8000-000000000000`，但它运行后临时文件读到 42，故这只能证明当前临时 D1 可见版本 42，不能证明之前 503 的确切根因，也不能单凭该命令证明候选账号在隔离应用里可登录。原始候选 DB/WAL/SHM 均未改动；隔离副本与诊断目录继续保留。没有触碰 NAS 活动库、正式容器、OCI 或外部路由。下一步仍需针对隔离 Wrangler `/api/health` 的数据库异常取得具体错误，同时检查健康实例读到的低敏表计数与用户身份匹配结果；未完成这些验收前，不恢复、不切流量、不宣称 NAS/OCI 同库同步完成。
- 2026-11-30 补记隔离实例日志：保存的服务日志只显示 Wrangler 在 `127.0.0.1:3300` 启动成功及 `GET /api/health` 返回 503（64 ms），没有数据库堆栈；当前仓库 health handler 对 `ensureDb()` 和 schema 查询使用空 `catch`，会把任意错误折叠为 `database=failed`，所以现有证据无法区分具体 D1 绑定错误、迁移/查询异常或版本差异。源候选有效 schema 42 与仓库目标 42 相同，故之前将“schema 6 不兼容”作为解释应撤回。没有再启动隔离服务或改任何数据库。下一步若继续，应在全新临时副本运行只读诊断版本，令 health 临时记录/返回脱敏错误类别与 request ID（不输出 SQL 参数、用户或财务内容），再定位并修正隔离启动问题；不得把诊断改动部署到生产，也不得在结果不明时对候选库做迁移或恢复。
- 2026-11-30 对 NAS 正式容器实际挂载的 D1 数据库再做只读 SQLite URI 检查（含活动 WAL）：路径为 `/app/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/faaf2b0445ab934c3aac48ddf0cdfade8f9bac050be98993748742cdd2cb05fb.sqlite`；`PRAGMA integrity_check=ok`，有效 schema 为 41，低敏计数 `app_users=0`、`app_identities=0`、`ledgers=3`、`transactions=1`。与 OCI 候选快照有效 schema 42、`app_users=1`、`app_identities=0`、`ledgers=1`、`transactions=0` 明确不同，证明两个数据集当前不一致；不能依据用户在某界面注册过账号，就推断该账号已落在此 NAS 活动库。没有查询任何账号标识或流水内容，没有写入/迁移/修复数据库，也没有重启服务。恢复/迁移方向和账号归属仍须明确，保持 NAS 与 OCI 原数据均不动；跨设备同库验收未完成。
- 2026-11-30 为排查隔离健康检查增加本地源码诊断日志：`app/api/health/route.ts` 只在服务端输出请求 ID 与失败阶段（ensure/connect/schema），schema 版本不匹配时仅记录预期与实际版本；公开 health JSON 保持最小字段，不输出异常消息、SQL、用户标识或账务内容。该改动只在未发布工作区，尚未构建、部署或验证，不会影响当前 NAS/OCI 实例。正式部署前仍须先生成并验证 NAS 数据库及配置的可恢复备份，并审阅工作区中的全部相关改动。
- 2026-11-30 追查 NAS 账号记录的来源：源码显示 schema 22 迁移只创建 `app_users` 与 `app_sessions` 表，没有导入旧版本地用户；新注册账号由 `/api/auth` 写入 `app_users`。所以 NAS 活动库目前 `app_users=0` 代表该活动数据库里没有注册身份记录，旧账本仍可能留在同库。手机设置截图显示当前服务地址 `https://ledger.985251.xyz`，而部署记录中 `ledger.985251.xyz` 是 OCI、NAS 的独立入口是 `ledger-nas.985251.xyz`；结合 OCI 快照有 1 条用户记录，最符合证据的解释是手机实际登录 OCI，NAS 中的 3 个账本/1 笔流水则属于无注册用户记录的数据集。但尚未以不暴露账号信息的方式核对 OCI 快照内的具体账号身份，因此这仍是高置信推断而非身份匹配结论。不要在 NAS 新建替代账号、导入 OCI 凭据或合并/覆盖数据；先保护并识别 NAS 当前本地数据与手机账号归属，再确定保留 NAS 用户数据的迁移方案。
- 2026-11-30 先测 NAS 备份卷再建立更新前数据库保护点：`/app/backup` 所在 ZFS 卷 3.7 TB、已用 2.9 TB（79%）、可用 788 GB；盘点时 `/app/backup` 约 3.5 MB，未发现既有正式命名的 `nas-*.sqlite` 恢复点，旧 `restore-check-*` 副本和 `restore-candidate-oci-20261129` 均作为未结案/候选材料保留，没有清理。使用 SQLite 在线备份 API 从活动库创建 `/app/backup/nas-primary-20261130.sqlite`（872,448 B，文件权限 `0600`）。独立只读打开该快照核验 `PRAGMA integrity_check=ok`、schema 41、`app_users=0`、`app_identities=0`、`ledgers=3`、`transactions=1`；SHA-256 `e5cfa37dac2c808c27ba712468deb4695b1eee375b6826488f368ecf13ca025c`。该快照是一个 NAS 本地恢复点；Compose/邮件等运行配置未纳入，也尚未上传 OCI，因此不是完整异地恢复点。活动库未修改，主服务未重启；正式恢复与同库读写验收仍未完成。
- 2026-11-30 修复备份代理对 NAS 旧账本库的错误拦截：实际 NAS D1 快照为 `app_users=0`、`ledgers=3`，旧版代理要求至少有一个注册用户，故不能为这份有账本的数据生成/验证备份或隔离恢复候选。工作区 `deploy/nas/backup-agent/backup-agent.mjs` 现允许用户数为 0，但仍拒绝空账本、无效/超出范围计数、完整性失败或清单计数不匹配的快照；未修改任何活动数据。另根据 sidecar 直接从 ZFS/FUSE 源路径打开 SQLite 会失败的现场证据，将流程改为先复制数据库与 WAL 到容器临时盘，再在复制前后比对 inode、大小和纳秒时间戳，源文件变化即中止，随后仅从临时副本用 SQLite 在线备份生成独立快照。这样绕过源路径 `SQLITE_CANTOPEN`，并防止明显的并发写入竞态；实际 NAS 上仍需在部署后验证是否成功。`node --check` 和 `git diff --check` 通过。NAS 上目前仍运行旧诊断镜像 `neo-ledger-backup-agent:diagnostic-20261124`；此补丁只在工作区，尚未构建、部署、上传 OCI 或实际跑通备份。重建 sidecar 前须先把活动 Compose 与独立密钥配置做权限受限、可恢复副本，并验证有效数据库挂载与当前备份保留数；此次未读取或记录任何密钥值。
- 2026-11-30 在 NAS Docker 界面只读查看旧 sidecar 日志，确认 11 月 28、29、30 日每天都以同一旧版错误失败：扫描不到符合“包含账号和账本表”的库，并且直接 SQLite 检查对活动 D1 文件返回 `unable to open database file (14)`。因此不是 OCI 收件端已确认备份或仅有一次性偶发错误；sidecar 已连续多天未上传。日志里没有凭据或财务内容。没有刷新/重启容器、下载日志、改运行配置或更动 NAS 数据。
- 2026-11-30 通过极空间文件管理器确认 Docker 项目实际记录的 sidecar Compose 路径为 `/SATA-1-4T/Docker/neo-ledger/backup-agent-stack/compose-20261124-final/docker-compose.yml`，文件大小 634 B；这是运行项目的路径，不能以仓库模板或 `backup-agent-stack` 根目录中的旧 Compose 代替。新建的 `neo-ledger-config-rollback-20261130` 目录已保存旧的通用 Compose 和独立 `.neo-ledger-backup.env` 副本，但活动的 634 B Compose 尚未复制进去；文件管理器当前未成功弹出复制菜单，故没有重建或更改运行项目。未打开/读取密钥内容。之后本机为已修复源码构建 `neo-ledger-backup-agent:nas-primary-20261130`（linux/amd64，镜像 ID `d347a9d77aa5a802bbf7505f014860efb28f3152d03e25616116a48f952ab5ff`），导出 81 MB 上传包 `release-artifacts/nas-upload/neo-ledger-backup-agent-nas-primary-20261130-amd64.tar`（SHA-256 `44022babf09d4191ee2d658a2fb3ef0c75c7464181dcaceb272807e74d5b06bf`，权限 0600）。宿主机与镜像内 Node 语法检查、`git diff --check` 通过；镜像内无密钥配置时 `prepare-restore` 按预期失败关闭。镜像尚未上传或导入 NAS，也未连接真实 NAS 只读数据卷、未完成新快照生成、OCI 收件验证或隔离恢复。重建前仍须先复制并核对活动 Compose，确认运行时卷映射与 `.neo-ledger-backup.env` 保持原样，再审阅精确 Compose diff；数据用户/账本身份不匹配与 NAS/OCI 同库读写验收仍是独立未完成事项。
- 2026-11-30 后续完成 r2 镜像部署与单份 NAS→OCI 加密备份：用户把镜像包上传到极空间后，导入 `neo-ledger-backup-agent:nas-primary-20261130-r2` 成功。仅将活动独立 sidecar Compose 的镜像标签更新到 r2 并重建；保留容器安全选项、独立 env_file、NAS `data:/source:ro`、`backup/nas-to-oci:/backup:rw` 挂载不变，主 `neo-ledger` 服务没有重建或停止。容器日志回执：`2026-11-30T15:43:06.315Z`，加密文件 43,304 B，SHA-256 `e0f2f08ee489e1659975b7052663e65344b658f706002420533c7109fb48add9`。OCI 状态 API 随后返回 HTTP 200；最新快照 ID、43,304 B、SHA-256 和时间均与上传回执一致。本地 sidecar 当前可见 1 份 `nas-*.bin` 密文，低于 3 份上限；没有清理任何历史或试验文件。随后以同一容器的隔离 `prepare-restore` 模式从 OCI 下载最新版本，验证下载摘要、AES-GCM 解密、归档成员、数据库摘要、SQLite `integrity_check` 和清单计数，并只新建 `/backup/restore-candidate-2026-11-30T15-48-17.202Z/`；输出的 OCI 快照 ID 为 `2ce749b9-2be0-4b14-aeac-7dfc0ecf9477`，数据库 `users=0`、`ledgers=3`、`schema=41`，明确报告 NAS 数据未变。至此已证明一份密文从 NAS 上传、在 OCI 提交、再下载解密并形成隔离候选的往返链路可用。远端接收器实现按最近 3 份保留；状态 API 只返回最新快照而不暴露列表，当前无法从该 API读取远端总数。尚未在独立应用实例上完成恢复启动/读写演练。不要将该候选覆盖到 NAS 主库。手机截图里的服务地址仍为 `https://ledger.985251.xyz`（OCI），而 NAS 是 `https://ledger-nas.985251.xyz`；因此 NAS 与手机账号/账本并未证明共享同一数据库。下一步是在隔离环境对候选做应用级恢复验证，并核清账号身份/账本归属；完成前禁止迁移、合并、恢复覆盖或把 OCI 设为第二写入端。

- 2026-12-01 对 OCI 2026-11-29 归档的既有隔离校验副本执行只读身份匹配：唯一用户的用户名与用户此前提供的登录账号一致（仅输出匹配布尔值和用户数量）。这确认该历史副本包含该账号标识，但不证明密码可用或包含截至当前的最新数据。未改动生产数据库；仍需完成隔离应用启动及恢复验证。
