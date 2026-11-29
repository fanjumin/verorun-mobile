# Tarka 移动端「设置中心 + 云端账户 + 中继登录」接线方案 v1.0

**日期**：2026-11-26　**范围**：`verorun-mobile`（PWA/APK）/ `verorun-code`（内核与官网 auth-center）/ `verorun-workplace`（桌面壳与中继客户端）
**一句话**：移动端要经 `tarka.cn` 中继才能连家里的桌面端，所以必须先有「云端账户」；但账户只负责**找到并授权通道**，不替代桌面端的设备绑定。设置中心就是把这两套凭据、订阅、文件、缓存、安全收在一处，让用户永远知道「我现在连的是谁、凭什么、出问题该点哪」。

---

## 0. 五条结论

1. **当前没有设置页**。顶栏「三」打开的是 `#sheet` 快捷菜单，只有新对话/产物/文件/邮件/关于/刷新/退出登录；账户、订阅、连接、缓存、安全全部没有落点。
2. **当前登录不是 tarka.cn 账户**。移动端登录门走核心仓 `/admin/login`，凭据是 `sso_token` cookie（7 天）；它只证明「你登录过这台桌面」，不证明「你是 tarka.cn 的哪个订阅用户」。
3. **当前中继没有账户鉴权**。`mobile_relay.py` 只按 `instance_id` 路由 + 路径白名单 + 限流；鉴权权威在桌面内核的 `dev_` token。README 明确写着「官网用户登录 / 设备绑定信息回填」**尚未实施**。这就是本轮要补的洞。
4. **必须做成两层凭据，不能合并**。云端会话（`tarka.cn`）负责「你是谁、有没有权益、能连哪台实例、发中继票」；设备 token（`dev_`）负责「这台手机是否被这台桌面授权」。云端 JWT 绝不转发给桌面，设备 token 也绝不拿去当官网登录态。
5. **设置不是堆菜单，是五个域**：账户与订阅、连接与配对、文件与存储、安全与风险、通知与偏好。搜索是全局入口，设置页内只做过滤；清缓存与解绑必须分开，避免「清个缓存把配对清了」。

---

## 1. 真实接线审计（以代码为准）

### 1.1 当前拓扑与目标拓扑

```
【现在】手机 PWA 由桌面内核 /m/ 直接提供
手机 ──(局域网 http 或 /relay/i/<iid>)──▶ desktop kernel :8084
        Authorization: Bearer dev_…
        没有 tarka.cn 账户参与；中继不知道用户是谁

【目标】手机 PWA 由官网/中继域提供，账户先登录
手机 ──https──▶ agent.tarka.cn（PWA 壳 + 中继入口）
   │                 │
   │  ① 云端会话      │ ② 中继票 relay ticket（60s，绑 user+instance）
   ▼                 ▼
tarka.cn auth-center ──▶ mobile_relay ──▶ relay_agent（用户电脑，出站长连）──▶ kernel :8084
   │                                          │
   └─ user_subscriptions / deploy_codes       └─ 仍只认 dev_ token
```

**关键边界**：中继是「通道」，不是「身份权威」。它拿不到实例库，也没有订阅库；账户与权益校验必须发生在 `tarka.cn` auth-center，中继只验一张短票并把请求转给桌面。桌面仍按原有 `dev_` token 验设备，双层都过才返回数据。

### 1.2 移动端菜单：没有设置

| 入口 | 真实 DOM/代码 | 现状 |
| --- | --- | --- |
| 顶栏「三」 | `#btn-menu` → `openSheet()` → `#sheet` | 只有 7 个快捷项，无分组、无账户头、无搜索 |
| 菜单项 | `btn-new` / `btn-artifacts` / `btn-files` / `btn-mail` / `btn-about` / `btn-reload` / `btn-logout` | 关于用 `window.alert`；退出是 `/admin/logout` 链接 |
| 我的设备 | 无独立页 | 只在视觉稿 meSheet 里出现过，源码没有 |
| 设置 | 无 | **本轮新增** |

### 1.3 登录：核心仓 `sso_token` 与 tarka.cn 账户是两套

| 层 | 真实实现 | 作用域 | 缺口 |
| --- | --- | --- | --- |
| 核心仓管理员登录 | `/admin/login`，`sso_token` cookie，HttpOnly、7 天 | 当前桌面域 | 只证明「这台桌面的管理员」；换一台桌面、走中继就不成立 |
| 官网账户 | `auth-center`：`/auth/sms/login`、`/auth/email/register`、`/user/password/login`、`/user/profile`、`/auth/logout`；JWT `app_name=main`，`sso_token` 种在 `.tarka.cn`（`DEPLOY_DOMAIN`） | `tarka.cn` 主域 | 移动端没有接；也没有把账户与桌面实例关联 |
| 设备绑定 | `/m/pair/claim` → Ed25519 challenge/verify，`dev_` token 30 天 | 单台桌面实例 | 不知道绑定属于哪个云端 user |

**结论**：移动端「应该登录」不是再加一个登录页，而是把**官网账户**接进来，并建立 `user_id ↔ deployment_code ↔ instance_id` 的映射。只有这样，中继才知道「这个手机要连的那台机器，是不是这个账号的」。

### 1.4 中继：路由能力完整，账户能力为零

| 事实 | 代码依据 | 影响 |
| --- | --- | --- |
| 只按 `instance_id` 路由 | `mobile_relay.py` 的 `/relay/i/<iid>/...` | iid 是 uuid4，不可枚举，但**不是凭据**；拿到 iid 就能尝试打路径 |
| 路径白名单双端 | 中继 `ALLOWED_PREFIX` + 桌面内核 `ALLOWED_SCOPE` | 挡住 `/admin/users` 等后台，但挡不住「同一白名单内的跨用户访问」 |
| 鉴权在内核 | `shared/device_token.py` 验 `dev_` | 没有 `dev_` 仍能建立到中继的连接，只是每个请求 401；中继层没有账户闸 |
| 桌面侧客户端 | `relay_agent.py`，HMAC `MOBILE_RELAY_SECRET` 握手 | 只证明「这台桌面是合法 agent」，不证明「哪个用户」 |
| 官方定位 | `relay.README.md`：「官网用户登录 / 设备绑定信息回填」尚未实施 | 本轮正是补这个未实施项 |

### 1.5 订阅：桌面看部署码，官网看 user_subscriptions，移动端看本地 license

| 闸 | 真实来源 | 判定 | 后果 |
| --- | --- | --- | --- |
| 桌面功能锁 | `auth-center/services/license_service.py`：`deployment_code` + `license_status`；到期即锁 fail-closed | `valid` | 桌面不可用 |
| 官网订阅 | `auth-center` 的 `user_subscriptions` / `app_authorizations`；`plugins/subscription` 的 `sub_items` / `deploy_codes` | `status=active` + `period_end` | 官网权益 |
| 移动端配对闸 | `admin/routes/mobile_bind.py` 的 `_mobile_entitled()` → `LicenseService().get_status()['valid']` | 付费即支持，不分档 | 未付费返回 403 `mobile_requires_paid` + `purchase_url` |
| 账户 ↔ 部署码 | `deploy_codes.user_id` 已存在；`subscription_heartbeat` 只上报 `hostname/version` | **没有 instance_id** | 官网无法知道「这个账号对应哪台中继实例」 |

**建议口径**：移动端中继访问要求「云端账户有效 + 该账户下有可用部署码/订阅 + 实例已登记」；桌面功能仍按原 license 锁。两个闸各管一段，不互相替代。若用户只有桌面部署码、没有官网账户，提供「用部署码绑定账户」的认领流程，避免重复付费。

### 1.6 文件上传：链路在，管理不在

| 能力 | 真实实现 | 限制/缺口 |
| --- | --- | --- |
| 选文件 | composer 回形针 `#btn-attach` → `#file-input`，多选 | 无拖拽、无拍照入口、无进度百分比 |
| 上传 | `POST /admin/agent-matrix/files/upload`，落 `outputs/inbox/` | 单文件 **25MB**；扩展名白名单；失败只 toast |
| 附件随消息 | `runtime.pending` → `history` + `attachments` → `chat/stream` | 上传中禁用发送；移除只移本地 |
| 浏览 | `GET /files/list`（只读）、`/files/raw`、`/files/sheet`、`/files/preview/pdf` | **没有删除/重命名/新建**；手机不能管理桌面文件 |
| 我的上传 | 无 | 没有「传过什么、多大、成功没有、重新传」的页面 |
| 文本注入 | `_read_uploaded_attachments()` 会把文本类附件正文拼进 LLM 上下文 | 提示注入风险；需要长度上限与「附件内容不可信」标注 |

### 1.7 缓存与本地数据：清缓存会误伤配对

| 存储 | 键/库 | 内容 | 清掉后果 |
| --- | --- | --- | --- |
| localStorage | `verorun.mobile.binding.v1` | instance_id / device_token / base / relay | **必须重新配对** |
| localStorage | 会话历史键（按 instance_id） | 对话记录 | 丢上下文 |
| IndexedDB | `verorun-mobile-keys/keys/ed25519` | 不可导出私钥 | **必须重新配对** |
| CacheStorage | `verorun-mobile-v14` | PWA 壳 + 品牌图标 | 下次要重新下载壳 |
| 语音 | Vosk 引擎 + 43MB 中文模型 | 本地识别 | 下次要重新下载 43MB |
| 快照（规划） | IndexedDB `snapshots` | 首页/自选/文档元数据 | 离线不可读 |

### 1.8 搜索：只有标的搜索，没有全局搜索

- 桌面 `searchSymbols` → `GET /api/search`，只搜标的。
- 移动端自选页只有一个输入框，过滤本地列表。
- 对话、产物、文件、邮件没有统一搜索入口；用户想找「上周中芯国际那份研报」只能翻列表。

### 1.9 连接态：已有琥珀横幅，但设置页没有「诊断」

现有 `#offline` 横幅 + 重试可用；但用户不知道为什么断、当前走直连还是中继、最后同步何时、要不要重新配对。设置中心必须承接「连接诊断」，而不是让用户猜。

---

## 2. 账户与中继：两层凭据、一次登录

### 2.1 三个凭据，各管一段

| 凭据 | 存放 | 生命周期 | 发给谁 | 能做什么 | 绝不能做什么 |
| --- | --- | --- | --- | --- | --- |
| 云端会话 JWT / `sso_token` | `.tarka.cn` HttpOnly cookie（PWA 同域自动带） | 7 天，可刷新 | 只发 `tarka.cn` / `agent.tarka.cn` 的官网接口 | 读账户、订阅、实例列表；换中继票；退出 | 不发给桌面内核；不放进 URL；不写 localStorage |
| 中继票 `relay_ticket` | 内存（每次开页/续期） | **60 秒**，单实例单用途 | 只发 `agent.tarka.cn/relay/i/<iid>/...` | 证明「这个云端用户此刻被允许走这条中继」 | 不落盘、不分享、不替代 `dev_` |
| 设备 token `dev_` | localStorage binding | 30 天，可吊销 | 只发桌面内核（直连或中继转发） | 读对话/文件/产物/邮件 | 不当官网登录态；不扩 scope |

### 2.2 目标登录流程

```
首次：
1. 手机打开 https://agent.tarka.cn/m/ → 未登录 → 登录页（手机号/邮箱/密码）
2. 登录成功：auth-center 种 .tarka.cn sso_token → 返回 user/profile（tier、昵称）
3. GET /api/mobile/instances → 该账号下已登记的桌面实例
   - 有实例且在线：显示「连接」；仍需设备配对（dev_）
   - 无实例：引导「在桌面端生成配对码」
4. 输入 6 位码 / 扫码 → /m/pair/claim（经中继或直连）→ Ed25519 握手 → dev_
5. 绑定记录写 account_id；中继票按 instance_id 签发
日常：
1. 打开 → 云端会话有效？→ 拉 instances → 选在线实例
2. POST /api/mobile/relay/ticket {instance_id} → ticket
3. /relay/i/<iid>/m/auth/challenge + verify（带 ticket + dev_）→ 进主壳
```

### 2.3 账户 ↔ 实例怎么建立

**推荐：桌面主动登记，账号认领。** 不要求用户手抄 instance_id。

1. 桌面端已有 `deployment_code`（`LicenseService` 的本地配置）与 `instance_id`（`/m/instance`）。
2. 桌面 `relay_agent` 启动后，除 HMAC 中继握手外，向 `tarka.cn` 上报一次：
   `POST /api/mobile/instance/heartbeat`
   `{deployment_code, instance_id, relay_url, version, hostname, ts, sig}`
   `sig = HMAC(deployment_code, instance_id + ts)`，服务端用部署码反查 `deploy_codes.user_id`。
3. auth-center 新增 `mobile_instances` 表：`user_id, instance_id, deployment_code, display_name, relay_url, last_seen, status`。
4. 手机登录后 `GET /api/mobile/instances` 只返回该 `user_id` 的实例。
5. 用户也可在设置页「用部署码认领」：输入部署码 → 服务端校验归属 → 把 instance 挂到当前账号。用于「先买桌面、后注册官网」的老用户。

**为什么不靠扫码传账号**：二维码是桌面生成的，里面只有 `code/iid/bases/relay`，没有云端身份；把 user_id 塞进二维码会带来伪造与隐私问题。扫码只解决「配哪台」，登录解决「是谁」。

### 2.4 中继票：让中继第一次有「用户闸」

**签发**（`tarka.cn` auth-center，需登录）：

```
POST /api/mobile/relay/ticket
{ "instance_id": "7d3a…c91f" }
→ { "ticket": "<JWT 60s>", "relay_base": "https://agent.tarka.cn/relay/i/7d3a…c91f", "exp": 1764… }
```

JWT claims：`sub=user_id`、`iid`、`bid`（可选绑定 id）、`aud=relay`、`iat/exp`、`jti`。签名用 auth-center 的 `JWT_SECRET`；中继通过共享公钥/JWKS 或内网 introspection 校验。若不想让中继持有 JWT 密钥，用 `POST /api/mobile/relay/introspect` 内网回查，中继只缓存 30 秒。

**校验**（`mobile_relay.py` 新增，不改现有路径）：

```
请求 /relay/i/<iid>/...
必须带 X-Relay-Ticket: <ticket>
校验：签名、exp、aud=relay、ticket.iid == 路径 iid
失败：401 relay_ticket_missing / 403 relay_ticket_invalid / 403 relay_ticket_instance_mismatch
通过：剥离 X-Relay-Ticket，再转发给 relay_agent；不把 ticket 透给桌面
```

**为什么 60 秒**：票只用于建立一次页面会话/一次请求批次；过期后手机用云端会话换新票。这样即使票被日志/代理抄走，窗口也极短。票不写 URL，避免 Referer/历史泄露。

**桌面仍是最终闸**：中继放行后，桌面 `device_token` 校验照旧。中继票证明「云端允许」，`dev_` 证明「设备被这台桌面授权」，两者都过才出数据。

### 2.5 端点契约（新增/复用）

#### 官网账户（auth-center，复用为主）

| 端点 | 方法 | 入参 | 返回 | 说明 |
| --- | --- | --- | --- | --- |
| `/auth/login-methods` | GET | — | `methods[]`, `register_methods[]` | 登录页动态渲染；密码登录永远有，短信/邮箱注册按插件 |
| `/auth/sms/send` | POST | `phone, purpose` | `{ok}` | 验证码；限流按 IP/手机号 |
| `/auth/sms/login` | POST | `phone, code, device_name, device_type` | `{token,user}` + cookie | 手机号登录 |
| `/auth/email/send` | POST | `email, purpose` | `{ok}` | 邮箱验证码 |
| `/auth/email/register` | POST | `email, code, password, username` | `{token,user}` + cookie | 注册；建议官网网页完成，App 内只做跳转 |
| `/user/password/login` | POST | `phone|username|email, password, captcha_id?` | `{token,user}` + cookie | 密码登录；失败 5 次要 captcha |
| `/user/profile` | GET | — | `id, nickname, avatar, tier, tier_expire_at, calls_remaining` | 账户页数据 |
| `/auth/refresh` | POST | cookie | 新 token | 7 天续期 |
| `/auth/logout` | POST | — | `{ok}` | 吊销 jti + 清 cookie |

#### 移动账户/实例（新增，auth-center）

| 端点 | 方法 | 入参 | 返回 | 错误 |
| --- | --- | --- | --- | --- |
| `/api/mobile/session` | GET | — | `{account:{id,nickname,avatar,tier,tier_expire_at}, instances:[…], entitlement:{mobile:bool,reason}}` | 401 `login_required` |
| `/api/mobile/instances` | GET | — | `{items:[{instance_id,display_name,relay_online,last_seen,version,deployment_code_masked}]}` | 空数组不是错误 |
| `/api/mobile/instances/claim` | POST | `deployment_code` | `{instance_id,display_name}` | 404 `code_not_found`；409 `already_bound` |
| `/api/mobile/instances/{iid}` | DELETE | — | `{ok}` | 仅本人；解绑后中继拒绝 |
| `/api/mobile/relay/ticket` | POST | `instance_id` | `{ticket,relay_base,exp}` | 403 `not_entitled`；404 `instance_not_found`；409 `instance_offline` |
| `/api/mobile/instance/heartbeat` | POST | `deployment_code,instance_id,relay_url,version,hostname,ts,sig` | `{ok,user_id}` | 401 `bad_sig`；404 `unknown_code` |

#### 订阅（复用 `plugins/subscription`）

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/subscription/api/my` | GET | 当前订阅、到期、状态 |
| `/subscription/api/items` | GET | 可购档位/插件包 |
| `/subscription/api/check/<item_key>` | GET | 单项权益 |
| `/subscription/api/checkout` | POST | 下单/支付二维码 |
| `/subscription/api/orders` | GET | 订单 |
| `/subscription/api/my/invoices` | GET | 发票列表 |
| `/subscription/api/my/invoices/<no>/download` | GET | 发票下载 |

#### 设置页聚合（移动 BFF，`/m/api/settings`）

| 端点 | 方法 | 返回 | 说明 |
| --- | --- | --- | --- |
| `/m/api/settings/summary` | GET | `{account, subscription, connection, storage, notifications, version}` | 设置首页一次拿全；缺段 `degraded` |
| `/m/api/settings/storage` | GET | `{local:{history,snapshots,previews,asr}, server:{inbox_count,inbox_bytes}}` | 只读统计；服务端大小来自 `/files/list` 汇总 |
| `/m/api/settings/storage/clear` | POST | `{scope:previews|snapshots|history|asr|all_local}` | 只清本地；**永远不动 binding/keys** |
| `/m/api/settings/diagnostics` | GET | `{route,latency_ms,last_sync,instance_id,relay_online,version,degraded}` | 一键复制脱敏文本 |
| `/m/api/settings/notifications` | GET/PUT | `{alerts,mail,jobs,dnd}` | P1；先存本地，推送接通道后同步 |

> 所有 `/m/api/*` 仍走 `dev_` scope；但 `session/instances/ticket` 属于官网域，走云端会话，不经过桌面设备 token。两套路由不要混在一个蓝图里，避免「没配对就看不了订阅」。

### 2.6 登录/注册的产品边界

| 项 | 建议 | 理由 |
| --- | --- | --- |
| 移动端注册 | **跳官网网页注册**，App 内只保留「没有账号？去 tarka.cn 注册」 | 短信/邮箱验证码滥用、实名与协议同意都在官网统一处理；PWA 不必重复造 |
| 登录方式 | 手机号验证码 + 邮箱/用户名密码；微信登录 P1 | auth-center 已有能力，不新增后端 |
| 未登录能看什么 | 只看「登录引导 + 连接说明」，不看任何缓存业务数据 | 云端数据与桌面数据都属个人 |
| 已登录未配对 | 可看订阅/实例列表，进入配对引导 | 账户与设备解耦 |
| 退出登录 | 吊销云端会话 + 清 cookie；**保留**设备绑定与本地缓存，标记「未登录」 | 下次登录可继续用同一配对；避免误清 |
| 解除绑定 | 单独入口，二次确认；吊销 `dev_`、删私钥、删该实例历史 | 与退出登录分开，危险动作明确 |
| 切换账号 | 若新账号下没有当前实例的归属 → 解绑当前实例或提示先认领 | 防止 A 账号的手机继续读 B 账号桌面 |
| 注销账号 | 跳官网账户注销流程；App 内说明影响（订阅、实例、数据） | auth-center 已有 `/user/account/delete` |

### 2.7 安全清单

- **Cookie**：`sso_token` 必须 `HttpOnly + Secure + SameSite=Lax`，域 `.tarka.cn`；PWA 与 auth-center 同 registrable domain 才能自动带。跨域 fetch 用 `credentials:'include'` 且服务端 CORS 精确白名单，不允许 `*`。
- **CSRF**：所有写接口校验 `Origin` + 双提交 token；中继票接口只接受 `POST` + JSON。
- **中继票**：60s、绑 iid、一次性 jti（可选 Redis 去重）；不写日志、不写 URL、不转发桌面。
- **设备 token**：仍只放 `Authorization`；下载走短签名 URL，不再把 token 拼 query（现有 `withToken` 是待还债项）。
- **账户枚举**：登录失败统一「账号或密码错误」；部署码认领失败统一「码无效或不属于当前账号」。
- **限流**：`/api/mobile/*` 每 user 60/min；`relay/ticket` 每 user 10/min；配对 claim 沿用现有 IP 失败计数。
- **设备上限**：每账号建议 3 台手机；超出要显式移除旧设备。桌面端仍保持「一台桌面绑多手机」的现有语义，但每台手机只能绑一台桌面。
- **审计**：记录 `user_id, instance_id, action, result, ip_hash`；不记 token、不记邮件正文、不记文件内容。
- **丢失手机**：官网「登录设备」可远程吊销会话；桌面「移动端」页可吊销 `binding`；两者都要能单独完成。

---

## 3. 设置中心：信息架构

### 3.1 「三」打开什么

**推荐：点「三」进入全屏设置中心，不沿用底部小抽屉。**

- 小抽屉只能放 7 个快捷项，放不下账户、订阅、连接、文件、缓存、安全、通知、搜索。
- 全屏页有稳定返回路径，适合「设置 → 子页 → 返回」；底部抽屉无法承载二级页。
- 快捷动作（新对话/产物/文件/邮件）保留在设置中心顶部「快捷」区，不丢原有习惯。

```
顶栏：品牌 · 连接状态 · 搜索 · 头像
  │ 点「三」或头像
  ▼
设置中心 #/settings
  ├─ 账户卡：头像 / 昵称 / 套餐徽标 / 登录状态
  ├─ 搜索设置项（本地过滤）
  ├─ 快捷：新对话 · 产物 · 文件 · 邮件
  ├─ 账户与订阅
  │   ├─ 账户资料
  │   ├─ 订阅与权益
  │   ├─ 订单与发票
  │   ├─ 兑换部署码 / 恢复购买
  │   └─ 退出登录
  ├─ 连接与配对
  │   ├─ 桌面端状态（在线/离线/中继）
  │   ├─ 当前实例 / 重新配对
  │   ├─ 解除本机绑定
  │   └─ 连接诊断
  ├─ 文件与存储
  │   ├─ 我的上传
  │   ├─ 上传队列（失败重试）
  │   ├─ 离线缓存 / 清缓存
  │   └─ 存储占用
  ├─ 安全与风险
  │   ├─ 登录设备
  │   ├─ 应用锁（P1）
  │   ├─ 隐私与权限
  │   ├─ 风险揭示
  │   └─ 注销账号
  ├─ 通知与偏好
  │   ├─ 告警 / 邮件 / 任务完成
  │   ├─ 免打扰
  │   ├─ 语言 / 主题 / 字号
  │   └─ 默认邮箱 / 默认分析范围
  └─ 帮助与关于
      ├─ 使用手册 / 反馈
      ├─ 诊断日志（脱敏复制）
      └─ 版本 / 开源许可 / 关于
```

### 3.2 设置首页字段（一眼能看懂）

```
┌ 设置 ─────────────────────────────┐
│ ←  设置                    🔍      │
│ ┌ 账户 ────────────────────────┐  │
│ │ (头像)  jumin                 │  │
│ │        Tarka Pro · 2027-03-12│  │
│ │        已登录 · 手机号 138**** │  │
│ └──────────────────────────────┘  │
│  [新对话] [产物] [文件] [邮件]     │
│                                  │
│ 账户与订阅                  ›     │
│   订阅与权益 · 订单发票 · 兑换码    │
│ 连接与配对                  ›     │
│   ● 已连接 · 中继 62ms            │
│ 文件与存储                  ›     │
│   我的上传 12 · 缓存 12.4 MB       │
│ 安全与风险                  ›     │
│   登录设备 2 · 风险揭示            │
│ 通知与偏好                  ›     │
│   告警开 · 邮件开 · 免打扰关        │
│ 帮助与关于                  ›     │
│   版本 2.3.0 · 诊断                │
└──────────────────────────────────┘
```

**规则**：
- 账户卡是设置页唯一的「身份锚点」；未登录时整卡变成「登录 / 注册」按钮，其他个人数据区显示锁定态。
- 每个分组右侧只放一句「最重要状态」，不堆全部子项；点进子页再展开。
- 危险动作（退出、解绑、清全部、注销）统一放子页底部红色区，不在首页露脸。

### 3.3 各子页该有什么、不该有什么

| 子页 | 必须有 | 明确不做 |
| --- | --- | --- |
| 账户资料 | 头像、昵称、手机号/邮箱掩码、实名状态、修改密码、退出 | 不在这里改桌面 license、不改邮箱 SMTP |
| 订阅与权益 | 当前套餐、到期日、剩余额度、包含能力、续费、订单、发票、兑换码、恢复购买 | 不做应用内改价、不做退款审批 |
| 连接与配对 | 云端登录态、实例名、直连/中继、延迟、最后同步、重新配对、解除绑定、诊断 | 不展示 `MOBILE_RELAY_SECRET`、不展示他人 iid |
| 我的上传 | `inbox/` 文件列表、大小、时间、预览、下载、重新上传 | **不做删除/重命名**（服务端只读） |
| 上传队列 | 等待/上传中/失败/完成、进度、取消、重试、25MB 校验 | 不做后台无限上传、不做断点续传（P2） |
| 存储 | 会话/快照/预览/ASR 分类大小、清理范围、确认 | **不把 binding/私钥列进清缓存** |
| 安全 | 登录设备、退出其他设备、应用锁、隐私权限、风险揭示、注销 | 不做交易、不做代客理财、不做合规审批 |
| 通知 | 告警、邮件、任务完成、免打扰；说明 PWA 限制 | 不承诺 APNs/FCM 必达；不伪造推送开关 |
| 搜索 | 全局搜索入口、最近搜索、范围筛选；设置项本地过滤 | 不跨账号搜、不搜他人实例 |
| 关于 | 版本、内核版本、品牌、开源许可、反馈、诊断复制 | 不暴露内部路径/密钥/堆栈 |

---

## 4. 文件上传：从「回形针」升级为「上传中心」

### 4.1 真实能力与边界

| 项 | 现状 | 本轮设计 |
| --- | --- | --- |
| 单文件上限 | 25MB（`MAX_WORKSPACE_UPLOAD`） | 不改后端；前端预检，超限直接提示，不发请求 |
| 类型 | `ALLOWED_EXTENSIONS + CODE_EXTENSIONS + IMAGE_EXTENSIONS` | 选择器 `accept` 按白名单；未知类型提示「桌面端不支持」 |
| 落点 | `outputs/inbox/<stem>-<uuid6>.<ext>` | 不变 |
| 多选 | 支持 | 保留；队列串行上传，避免 waitress 排队 |
| 进度 | 只有「上传中」文案 | `XMLHttpRequest.upload.onprogress` 或 fetch + 流；显示百分比 |
| 失败 | toast | 队列保留失败项，可重试；错误码区分 413/415/401/网络 |
| 管理 | 无 | 「我的上传」读 `/files/list?dir=inbox`；只读 |
| 删除 | 无 | **不做**；需要删除回桌面端 |
| 安全 | 文件名清洗、路径校验 | 增加「附件正文不可信」标注；文本注入截断（建议 20k 字符/文件） |

### 4.2 交互流程

```
点回形针 → 系统文件选择（可多选/拍照）
  → 本地预检：大小 >25MB → 红色 chip「超过 25MB，桌面端拒收」+ 移除
  → 入队（等待）→ 串行上传（进度%）→ 成功（✓）/失败（! 重试）
  → 附件条显示「2 个附件 · 3.4MB」→ 发送时随 chat 带 rel_path
```

**关键细节**：
- 上传中禁用发送，但不禁用输入；用户可以先打字。
- 切后台/锁屏：上传可能被系统暂停；回到前台继续，不假装完成。
- 同一文件重复选择：允许，服务端会生成不同 `uuid6`；UI 用文件名+大小去重提示，不静默丢。
- 上传成功但发送失败：附件仍留在 `inbox`，可在「我的上传」找到；不自动重发。
- 文本类附件：UI 标「将作为资料投递给 Athena」，不承诺「已解析全文」。

### 4.3 「我的上传」页

```
┌ 我的上传 ────────────────────────┐
│ ←  我的上传            12 个 · 38MB│
│ [全部] [文档] [表格] [图片] [其他]  │
│ ┌──────────────────────────────┐ │
│ │ PDF 中芯国际研报.pdf           │ │
│ │     1.2MB · 09:12 · 已发送     │ │
│ │                    预览  下载 › │ │
│ ├──────────────────────────────┤ │
│ │ XLS 自选周报.xlsx  84KB · 失败  │ │
│ │     超过 25MB？重试            │ │
│ └──────────────────────────────┘ │
│ 说明：文件保存在桌面工作区 inbox/， │
│ 手机端只读；删除请在桌面端操作。    │
└──────────────────────────────────┘
```

- 列表来自 `/admin/agent-matrix/files/list?dir=inbox&limit=100`，按 `mtime` 倒序。
- 预览复用 `/files/raw`、`/files/sheet`、`/files/preview/pdf`；pdf 内嵌、xlsx 网格、pptx 转 PDF 三态。
- 服务端没有「上传记录」表，所以「已发送/失败」只能由本地队列补；跨设备不同步。UI 必须写清楚「本机上传记录」，不冒充云端历史。

### 4.4 配额建议

| 层级 | 建议 | 说明 |
| --- | --- | --- |
| 单文件 | 25MB 不变 | 后端硬限，改要动内核 |
| 单次消息 | 5 个文件 / 50MB | 前端限制，避免一次打爆 |
| 每日 | 100MB / 20 个 | 前端软限 + 服务端后续加；先提示 |
| 保留 | `inbox` 不自动清 | 桌面工作区由用户管理；手机不删 |

---

## 5. 缓存与「清缓存」

### 5.1 分级清理，绝不误伤配对

| 级别 | 清什么 | 不清什么 | 文案 |
| --- | --- | --- | --- |
| 轻清 | 预览临时文件、图片缓存、已完成的 toast/错误 | 会话、快照、绑定、ASR | 「清理预览缓存（约 6MB）」 |
| 标准 | 离线快照、会话历史（当前实例） | 绑定、私钥、ASR、上传队列 | 「清理离线数据（约 12MB），下次需联网加载」 |
| 深度 | 以上 + ASR 模型（43MB）+ CacheStorage 壳 | **binding / IndexedDB 私钥** | 「清理本地资源（约 55MB），语音需重新下载」 |
| 危险 | 解绑：binding + 私钥 + 该实例历史 | 账户云端数据 | 「解除本机绑定，需重新配对」 |

**实现顺序**：
1. `GET /m/api/settings/storage` 返回分类大小（前端 `navigator.storage.estimate()` + CacheStorage keys + IndexedDB 统计算）。
2. 清理动作只操作白名单 key/db；`clearBinding()` 与 `forgetKeypair()` **只能**由解绑调用。
3. 清完刷新设置页数字，给「已释放 X MB」；失败逐项报，不整页报红。
4. 清 CacheStorage 后不要立刻 `location.reload()`，否则用户以为崩溃；提示「下次打开更新」。

### 5.2 存储页线框

```
┌ 存储 ───────────────────────────┐
│ ←  存储与缓存                    │
│ 本机占用            58.6 MB      │
│ ▓▓▓▓▓▓▓▓▓▓░░░░░░  ASR 43MB 为主  │
│                                  │
│ 会话历史          3.2 MB   清理 › │
│ 离线快照          8.4 MB   清理 › │
│ 预览/图片缓存     6.1 MB   清理 › │
│ 语音模型          43.0 MB  删除 › │
│ PWA 壳            1.9 MB   清理 › │
│                                  │
│ [清理预览缓存] [清理离线数据]      │
│ 说明：不会删除账户、配对与私钥。   │
│ 解除绑定在「连接与配对」中单独操作。│
└──────────────────────────────────┘
```

---

## 6. 搜索：全局入口 + 设置内过滤

### 6.1 两个搜索，不要混

| 搜索 | 位置 | 范围 | 实现 |
| --- | --- | --- | --- |
| 全局搜索 | 顶栏放大镜 / 设置快捷 | 标的、产物、文件、邮件、会话 | `/m/api/search?q=&scope=all|stock|doc|file|mail|chat`，BFF 聚合，限 10 条/类 |
| 设置过滤 | 设置页搜索框 | 仅设置项标题/关键词 | 纯前端，输入即过滤，不请求 |

### 6.2 全局搜索规则

- 最少 2 字符，300ms 防抖；空态显示「最近搜索」（只存本地，最多 8 条）。
- 结果分组：标的 / 文档 / 文件 / 邮件 / 会话；每组最多 3 条，点「查看全部」进对应 Tab 带 `q`。
- 邮件搜索走现有 `/m/mail/inbox?keyword=`；文件搜索走 `/files/list` 名称过滤；产物搜索走 deliverables 标题/正文索引（BFF 先做标题）。
- **不跨账号、不跨实例**：搜索请求必须带当前 `binding_id` + `user_id`，BFF 校验一致；切换账号/解绑后本地最近搜索清空。
- 语音搜索：复用本地 ASR，识别文本填入搜索框，不自动发请求。

---

## 7. 设置页的状态与文案

| 状态 | 触发 | 设置首页 | 子页 |
| --- | --- | --- | --- |
| `logged_out` | 无云端会话 | 账户卡变「登录 / 注册」；个人区锁 | 订阅/实例显示「登录后查看」 |
| `login_expired` | 401 `login_required` | 琥珀条「登录已过期，请重新登录」 | 不跳配对；保留本地缓存 |
| `no_instance` | 已登录、无实例 | 「尚未绑定桌面端」+ 去配对 | 连接页给「生成配对码」指引 |
| `instance_offline` | 中继/直连都不通 | 「桌面端未连接 · 最后同步 09:31」 | 诊断显示两条链路都失败 |
| `relay_degraded` | 中继 502/超时 | 「中继暂不可用，已尝试直连」 | 诊断显示 relay 状态 |
| `not_entitled` | 403 `mobile_requires_paid` / `not_entitled` | 账户卡显示「未订阅」 | 订阅页给购买/兑换码，不报红 |
| `binding_revoked` | 401/403 设备 token 失效 | 回配对页 | 连接页「本机绑定已失效」 |
| `storage_low` | 估算 >80% | 存储行「空间不足」 | 建议清 ASR/快照 |

**文案原则**：账户问题说「登录」，通道问题说「中继」，桌面问题说「桌面端」，设备问题说「配对」。四类不许都写成「网络异常」。

---

## 8. 实施批次（每批 ≤3 个文件）

### P0：设置骨架 + 云端登录 + 连接页（约 5 天）

| 批次 | 文件 | 内容 | 验收 |
| --- | --- | --- | --- |
| 1 | `src/index.html`、`src/app.css` | 顶栏加「三」/搜索；新增 `#settings` 全屏容器与 6 个分组；删除重复 `id="offline"` | 点「三」进设置；返回不丢当前 Tab；无重复 ID |
| 2 | `src/settings.js`、`src/account.js` | 设置路由、账户卡、登录/退出、设置内过滤 | 未登录显示登录；登录后显示昵称/套餐；退出保留绑定 |
| 3 | `src/core/cloud.js`、`src/core/relay.js` | `api.mobile.session/instances/ticket`；中继票注入；`401 login_required` 映射 | 登录后可列实例；无票中继 401；票过期自动续 |
| 4 | `src/pages/settings-connection.js`、`src/core/connection.js` | 连接状态卡、实例、重新配对、解绑、诊断 | 桌面关机显示「未连接」；解绑后回配对；诊断可复制 |
| 5 | `admin/routes/mobile_api.py`、`auth-center/routes/mobile_api.py` | `/m/api/settings/summary`；`/api/mobile/session|instances|ticket`；`mobile_instances` 表 | 401/403/409 错误码齐全；无 token 不进业务 |

### P1：订阅 + 文件 + 存储 + 安全（约 6 天）

| 批次 | 文件 | 内容 | 验收 |
| --- | --- | --- | --- |
| 1 | `src/pages/settings-subscription.js`、`src/core/billing.js` | 套餐/到期/额度/订单/发票/兑换码 | 未订阅给购买入口；到期日准确；发票可下载 |
| 2 | `src/pages/settings-files.js`、`src/core/upload.js` | 我的上传、上传队列、进度、重试、25MB 预检 | 超限不发请求；失败可重试；列表只读 |
| 3 | `src/pages/settings-storage.js`、`src/core/storage.js` | 分类统计、三级清理、解绑隔离 | 清缓存后 binding/私钥仍在；解绑才清 |
| 4 | `src/pages/settings-security.js`、`src/pages/settings-notifications.js` | 登录设备、风险揭示、通知开关、免打扰 | 退出其他设备生效；风险文案不含交易承诺 |
| 5 | `src/pages/search.js`、`src/core/search.js` | 全局搜索、分组、最近搜索 | 2 字符起搜；不跨账号；邮件关键字可用 |

### P2：应用锁、推送、多设备（约 4 天）

- WebAuthn/系统生物识别应用锁（PWA 限制写清楚）。
- Web Push / APK 推送通道；设置页开关与系统权限联动。
- 多设备管理与「退出其他设备」；发票抬头/邮箱 P2。
- 上传断点续传/大文件分片（需后端配合，另立）。

---

## 9. 验收用例

1. 新用户从 `agent.tarka.cn/m/` 打开 → 未登录 → 手机号登录 → 账户卡显示昵称/套餐；刷新后仍登录。
2. 已登录但无实例 → 设置连接页显示「尚未绑定桌面端」，给「去桌面生成配对码」，不显示空白错误。
3. 桌面生成 6 位码 → 手机配对 → 设置连接页显示实例名、中继在线、延迟；重启手机仍免登录（cookie 有效）。
4. 桌面关机、手机有网 → 中继票签发返回 409 `instance_offline` → 横幅「桌面端未连接 · 最后同步」，不跳配对、不退出登录。
5. 云端会话过期 → 设置页「登录已过期」；重新登录后恢复，配对仍在。
6. 退出登录 → 云端 cookie 清除；本地 binding 与历史仍在；设置页变「登录」；再次登录可继续用原配对。
7. 解除绑定 → `dev_` 吊销、私钥删除、该实例历史清空；旧手机请求 401；设置页回配对引导。
8. 订阅到期 → 账户卡显示「已到期」；中继票 403 `not_entitled`；订阅页可续费/兑换码；不出现「网络异常」。
9. 文件 26MB → 前端立即提示「超过 25MB，桌面端拒收」，不发请求；24MB → 进度到 100% 后 chip 变✓。
10. 上传失败断网 → 队列项保留「失败」；恢复后点重试成功；不重复生成两条记录。
11. 「我的上传」显示 `inbox` 文件；预览 pdf/xlsx 正常；页面注明「只读，删除请到桌面端」。
12. 清「预览缓存」→ 会话/绑定/ASR 不变；清「深度」→ ASR 删除、binding 仍在；解绑才删私钥。
13. 设置内搜索「缓存」→ 只过滤出存储项；全局搜索「中芯」→ 标的/文档/文件/邮件分组，不出现他人数据。
14. 未登录直接访问 `/m/api/settings/summary` → 401 `login_required`；带 `dev_` 但无云端会话 → 仍 401（账户层独立）。
15. 中继票过期 → 自动换票重试一次；仍失败 → 提示「中继会话过期，请重试」，不清绑定。
16. 设置页断网 → 账户/连接显示缓存态 + 「最后同步」；危险按钮禁用；不弹「登录失效」。
17. 切换账号且新账号无当前实例 → 阻止继续读数据，提示「先认领/解绑当前桌面」，不静默切换。
18. 桌面 `MOBILE_RELAY_SECRET` 不配 → 中继离线；设置诊断显示「中继未启用」，直连仍可用。
19. 手机丢失 → 官网退出该设备会话；桌面吊销 binding；两边任一做，手机请求 401，设置页提示重新登录/配对。
20. 诊断复制 → 只含版本/实例/链路/耗时/错误码，不含 token、cookie、邮箱正文、文件内容。

---

## 10. 需要拍板的 5 件事

1. **云端账户与桌面 license 是否同一账号**：建议「同一 auth-center 账号」，用 `deploy_codes.user_id` 绑定；老用户用部署码认领。否则会出现「官网登录了但桌面没订阅」的双重客服。
2. **移动端是否开放注册**：建议 App 内不注册，跳 `tarka.cn` 网页；减少短信滥用与合规成本。若要开放，至少加图形验证码 + 频率限制。
3. **中继票校验方式**：中继持公钥验 JWT，还是内网 introspection？建议 MVP 用 introspection + 30s 缓存，避免给中继发签名密钥；量大再换 JWKS。
4. **文件是否要服务端删除**：当前 `/files/list` 只读。建议 v1 不做删除，只做「我的上传 + 预览/下载」；要删除另开受控端点并过安全评审。
5. **清缓存范围**：建议「轻/标准/深度」三级，深度也不动 binding/私钥；「清全部本地数据」必须走解绑确认，不与缓存混在一起。

---

## 附：与现有文档的关系

- 主方案 `tarka-mobile-refactor-plan-v1.md` 升级 v1.3：新增「1.6 设置与云端账户」、连接模型第 4 条链路、设置目录与批次、验收 20–30。
- 视觉稿 `tarka-mobile-ui-v1.html` 升级 v1.3：新增 `#settings` 设置中心、账户/订阅/连接/文件/存储/安全/搜索子页；顶栏加「三」与搜索；composer 加上传队列演示。
- 配对/语音/断连细节仍以 `tarka-mobile-connectivity-voice-20261126.md` 为准；本文只补账户与设置，不重复。
