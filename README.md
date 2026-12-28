# R2 Fetch

支持可选管理密码的个人临时文件转存工具。浏览器只提交地址、查看状态和管理文件。Workers 从源站读取字节并写入私有 R2，关闭网页不影响队列。收件人使用限时链接或二维码直接下载。

> **公网部署建议设置 `ADMIN_PASSWORD`。** 未配置、空字符串或仅含空白时，打开站点就会进入管理主页。任何能访问该站点的人都可以查看任务、转存文件、生成下载链接、下载和清空全部文件，也会消耗你的 Cloudflare 配额。仅在所有访问者都可信时使用免密模式。私有 R2 桶和签名链接无法限制有权进入管理页面的人。

## 首次部署

在浏览器中打开本项目并 Fork 到自己的 GitHub 账号。以下操作在自己的仓库中完成。

1. 在 [Cloudflare 控制台](https://dash.cloudflare.com/) 选择账号，确认已有托管且状态为 Active 的域名。在「DNS → 记录」选一个**没有任何 DNS 记录**的空闲子域名，例如 `fetch.example.com`。不要预建 CNAME。进入「存储和数据库 → R2 对象存储」确认服务已开通，确认 D1 和 Queues 可用。遇到付款或升级提示请先自行评估并停止自动操作。项目不会代购服务。
2. 打开 [API Tokens](https://dash.cloudflare.com/profile/api-tokens)，选「Create Token → Create Custom Token」。只选目标账号和目标区域，按下表授权。可从账号首页复制 Account ID。Token 只在创建时显示一次，请保存在密码管理器中。
3. 打开仓库的 **Settings → Secrets and variables → Actions**，依次点 **New repository secret → Name / Secret → Add secret**，创建下列四项必填 Secret，并根据需要添加管理密码。手机看不到 Settings 时请启用浏览器的桌面版网站。不要在聊天、Issue、代码或 Actions 输入框中粘贴值。
4. 在 Cloudflare「Workers 和 Pages」检查同名 Worker。已有 Git 集成时先在「Settings → Builds」断开自动构建。项目会拒绝接管没有仓库标记的同名资源。不要删掉其他项目的数据。
5. 进入 **Actions**，如有提示先启用工作流，再打开「部署 R2 Fetch」，选择 **Run workflow → main → Run workflow**。main 更新也会触发。查看运行详情的 Summary，确认 HTTPS 和线上文件测试均通过。用浏览器打开 `https://fetch.example.com/`，将示例主机名换成你填的值。设置了密码就登录，否则直接进入主页。停用 workers.dev 和预览 URL，失败时不回退。

| GitHub Secret | 填写内容 |
|---|---|
| CLOUDFLARE_ACCOUNT_ID | 目标账号的 32 位十六进制 ID，不是 Zone ID |
| CLOUDFLARE_API_TOKEN | 上述自定义 Token，禁止使用 Global API Key |
| ADMIN_PASSWORD | **可选**。有值时需要登录，建议使用密码管理器生成至少 16 位随机密码。免密时跳过此项即可 |
| SIGN_SECRET | **两种模式都必填**。用密码管理器独立随机生成，建议 64 个随机字母数字或 32 个随机字节的十六进制编码，不复用密码 |
| CUSTOM_DOMAIN | 小写 ASCII 完整主机名，例如 `fetch.example.com`，不带协议、端口、路径、通配符、尾点或空格 |

部署 Token 所需权限如下。Cloudflare 界面不同语言的名称可能略有差异。

| 范围 | 权限 | 用途 |
|---|---|---|
| Account | Workers Scripts Edit、Workers CI Read | 发布 Worker、静态资源、Secrets 和定时器，检查 Builds 触发器 |
| Account | D1 Edit、Workers R2 Storage Edit、Queues Edit | 初始化、迁移、私有性检查及队列绑定 |
| Zone | Zone Read | 查找已激活区域，冲突由 Workers 域名接口检查 |

域名绑定使用 Workers Scripts 权限下的 Worker 自定义域名 API，无需全局 DNS 编辑权限。若账号的令牌策略另有限制，请按失败步骤核对，不要直接授予全账号管理员权限。只有部署步骤读取这些 Secret。账号 ID 和 Token 不传给 Worker。建议保护 main 分支、审查工作流和依赖更新。不要开启 CI 调试或上传临时配置。

## 切换管理模式

- **开启免密**。在自己仓库的 Actions Secrets 中删除 `ADMIN_PASSWORD`，重新运行部署工作流。GitHub 不接受空值时，直接删除即可。部署脚本会忽略 Cloudflare 中保留的旧密码，不会删除它。主页会显示免密提醒，并隐藏退出按钮。
- **恢复密码登录**。重新添加 `ADMIN_PASSWORD` 并部署。如果 Cloudflare 已保留旧密码，请使用相同的值，或按照下文的轮换步骤同步新密码。用浏览器无痕窗口确认出现登录页。
- **生效时间**。仅编辑 GitHub Secret 不会触发部署，操作完成后请手动运行工作流。切换模式不会改变文件的到期时间。两种模式都保留签名校验、写请求来源校验和限流。

## 转存与管理

- 一次最多 10 条，可粘贴多行。高级设置可为单链接指定名称，或选 10 分钟、30 分钟、1、3、6、12 小时。自动识别优先使用 Content-Disposition。按规范化 URL 去重，不按内容去重。
- 活跃任务每约 2.5 秒刷新，后台标签暂停轮询。进度按已写入的分片计算，速度为平均值。小文件可能一次完成。未知大小不显示百分比。取消立即使任务失效，在途网络请求可能要等当前分片结束或超时才释放资源。失败或取消可手动新建重试任务。
- 搜索、排序、复制、下载、二维码、撤销、重签和删除都在文件区。重签使旧链接失效。批量删除和清空要确认，逐个执行，中断后刷新重试。存储用量显示有效成品大小，调度另计转存中和待清理的预留空间。
- Worker 强制附件下载，支持 HEAD 和单段字节范围，非法或多段 Range 返回 416。分享链接等同临时访问权。撤销、删除和过期会阻止新请求，无法收回已传出的字节或中止已建立的下载。

## 架构与安全边界

Vue 3、TypeScript、Tailwind、Lucide 由 Vite 打包，Workers Static Assets 同站托管。Hono 提供管理接口。管理密码不写入数据库，D1 存储会话摘要、限流计数及任务。启用密码后，登录每 IP 每 10 分钟最多 5 次，成功清零。其他写接口每 IP 每分钟 90 次。Cookie 为 Secure、HttpOnly、SameSite=Strict，写请求校验 Origin 和自定义头。健康接口仅提供服务存活和挑战签名，不提供管理信息。避免给此域名添加缓存全部内容的规则，勿在日志和分析工具记录查询串。

| 资源 | 标识 | 用途 |
|---|---|---|
| Worker | r2-fetch | API、静态资源、消费和 Cron |
| R2 / BUCKET | r2-fetch-storage | Standard 私有对象，禁止 r2.dev 和自定义域名 |
| D1 / DB | r2-fetch-db | UTC 秒、分片 ETag 列表、租约与容量预留 |
| Queues / DOWNLOAD_QUEUE | r2-fetch-queue | 每消息执行一次探测、一个分片或合并 |

单条 SQL 原子领取并发槽、预留已验证的完整大小。每任务串行分片，按步骤号和租约去重。用原生 FixedLengthStream 校验字节数并提供背压。超过分片大小时，源站必须提供强 ETag、正确的 206、Content-Range 和长度，每片带 If-Match。按顺序合并并核对 R2 大小。网络中断仅重试当前步骤。中断发生在 R2 写入与 D1 提交之间时，可能覆盖同一个分片号，不能保证底层请求只计费一次。源站必须诚实地维护 ETag。缺少可靠长度、压缩编码、空文件、大文件不支持 Range 时安全失败。短文件支持源站忽略 Range。

签名使用 Web Crypto HMAC-SHA256，绑定配置域名、对象 ID、名称、到期时间和可轮换随机值。原下载地址只在待处理和可重试阶段存入 D1，完成即清空。避免提交含长期令牌的 URL。无需输入源站凭证。只允许标准 HTTP(S) 端口，拒绝 IP 字面量、特殊 IP 表示、内部名称和非公网 DNS 结果。每跳最多 5 次重定向，逐跳检查 A/AAAA，不转发管理头。DoH 预检与 Workers 实际连接的解析不能原子固定，**无法完全排除 DNS 重绑定**。仅转存可信链接，强烈建议用 SOURCE_HOSTS 限定自己控制的域名和必要跳转主机。HTTP 传输无法防篡改，优先使用 HTTPS。

## 配置与维护

在 GitHub 打开 `wrangler.jsonc`，点铅笔编辑 vars 后提交 main。数值用十进制字符串。时间均为秒，前端完成时间按设备时区显示。

| 参数 | 默认 | 含义 |
|---|---:|---|
| MAX_FILE_SIZE | 5000000000 | 单文件字节数，可调低，硬上限 5 GB |
| MAX_STORAGE | 10000000000 | 成品和进行中总预留字节上限 |
| FILE_TTL | 43200 | 从完成开始计时，仅影响新完成的文件 |
| LINK_TTL | 43200 | 默认有效期，建议取页面六个选项之一，总会截断至文件到期时间 |
| MAX_TASKS | 3 | 同时运行任务数，部署时同步队列并发 |
| MAX_RETRIES | 3 | 单步骤可恢复错误的重试次数 |
| CHUNK_SIZE | 33554432 | 分片字节数，支持 5 至 64 MiB |
| SOURCE_HOSTS | 空 | 逗号分隔的完整主机名，空时开放通过安全检查的公网来源 |

每五分钟 Cron 扫描，过期立即禁止访问。每轮最多处理 7 项删除以控制子请求，积压或平台异常会延后物理删除。失败项保留供下一轮重试。失联步骤在租约到期后可重发。长期未更新任务标失败，取消和失败记录约 12 小时后清除。建议保留 R2 默认的未完成分片生命周期规则，覆盖创建上传后尚未来得及写入 D1 的崩溃窗口。

部署脚本用仓库数字 ID 标记 Worker 和 D1，记录桶创建时间和队列 ID。首次初始化不接管未知归属资源。自动发现 D1 UUID，生成临时配置、应用 migrations，用 Wrangler 的 JSON secrets 文件只补缺失项。生成的 custom_domain 路由通过 Wrangler 同一域名接口单独提交，明确关闭作用域替换、DNS 和其他来源覆盖，避免非交互模式强制覆盖。Cloudflare 管理证书。CI 先检查 DNS、HTTPS、D1 和签名挑战，再转存 GitHub 的小型公开 Node.gitignore，下载比对并删除。若使用白名单，需允许 raw.githubusercontent.com 或将测试源换成你控制的小型静态文件。

- **更换域名**：修改 GitHub 的 CUSTOM_DOMAIN 并重跑。旧绑定保留，旧域名的 API 和下载不再接受请求。新站验证后，如需删除旧绑定请在 Worker → Settings → Domains & Routes 手动操作。
- **密码和密钥轮换**：为防止覆盖，改 GitHub Secret 不会替换现有 Worker Secret。先在 GitHub 更新，再到 Cloudflare → Worker → Settings → Variables and Secrets 编辑同名加密 Secret 并部署，随后重跑 Actions。改密码使旧会话失效，改 SIGN_SECRET 同时使旧链接失效。
- **更新与回滚**：合并到 main 自动更新。紧急时在 Worker → Deployments 选已知正常版本 Rollback，随后在 GitHub 回退相应代码，避免下次覆盖。Worker 回滚不撤销 D1 迁移、数据删除、域名和触发器。数据库变更前备份，必要时用 D1 Time Travel，恢复后核对 R2 实际对象。
- **日志**：先查看 GitHub Actions → 对应运行 → Summary 和失败步骤。Cloudflare → Workers 和 Pages → r2-fetch → Observability 查看资源用量和错误，Queues 查看积压。不要分享原始请求日志、完整下载地址或凭证。

## 免费额度和故障排查

按 Cloudflare 官方文档核对，实际以账号面板为准。额度由同账号其他服务共享，并非费用硬上限。

| 服务 | 主要限制 |
|---|---|
| [Workers](https://developers.cloudflare.com/workers/platform/limits/) | Free 每日 10 万请求、每次 10 ms CPU、50 子请求、5 个 Cron。Paid HTTP 默认 30 秒 CPU，可调至 5 分钟，默认 10000 子请求，1000 个 Cron。两者内存 128 MB，最多 6 个同时出站连接 |
| [R2](https://developers.cloudflare.com/r2/pricing/) | Standard 每月 10 GB-month、100 万 A 类、1000 万 B 类操作，超额可能计费，出站流量免费 |
| [Queues](https://developers.cloudflare.com/queues/platform/pricing/) | Free 每日 1 万操作，保留 24 小时，通常每消息 3 操作。[消费者](https://developers.cloudflare.com/queues/platform/limits/)和 Cron 单次墙钟时间 15 分钟 |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | Free 每日读 500 万行、写 10 万行，总存储 5 GB |

5 GB 按 32 MiB 分片约 150 片，含探测与合并约 456 次队列操作，重试另计。免费 CPU、慢源、平台限流和配额会导致失败，无法保证每个 5 GB 文件可用。首先降低 MAX_TASKS、降低单文件上限、减少重试和轮询页面数量，慢源可适当缩小分片。不要在不明确费用的情况下升级。有效链接被大量转发也会消耗请求额度。

- 配置缺失、403 或 API 错误：核对四项必填 Secret 和可选管理密码、目标账号、区域和 Token 权限。R2 未启用时请先在控制台确认。部署失败可能已创建部分资源。若归属检查失败请核实 D1 的 r2_fetch_owner 和资源标识，勿盲目删除同名资源。
- DNS 冲突或证书超时：改用空闲主机名，检查区域激活、CAA 和证书状态。等待签发后在 Actions 中重新运行。健康证明不匹配请确认两端 SIGN_SECRET 一致。
- 登录 429：等待 10 分钟。文件链接 403：确认剩余保留时间，未过期可重签。任务停滞：检查队列消费者、Cron、D1 和 CPU 限制。错误分片或长度不明时换稳定的文件直链。不要使用需要登录、验证码或返回 HTML 页面的地址。

## 开发与测试

Node.js 24。运行 `npm ci`、`npm run check`、`npm test`、`npm run build`、`npm run mobile`、`npx wrangler deploy --dry-run`。浏览器测试默认使用 /usr/bin/chromium，可设置 CHROME_BIN。测试在本地 workerd / Miniflare 中执行，模拟源站和部署 API，浏览器测试使用真实构建和本地 Worker。不是实际手机或线上计费测试。

交互调试时复制 .dev.vars.example 到 .dev.vars，填入随机签名密钥，按需填写本地测试密码。构建后执行 `npm run migrate` 和 `npm run dev`，访问本机 HTTPS 8787 端口。不要提交 .dev.vars 或 .deploy 开头的临时文件。

## 开源许可

R2 Fetch 采用 [GNU Affero 通用公共许可证第 3 版](LICENSE)（`AGPL-3.0-only`）。如果你修改了本项目并通过网络提供服务，须按协议第 13 条向所有通过网络与该修改版交互的用户显著提供免费获取该版本对应源代码的途径。

第三方依赖保留各自的许可证。
