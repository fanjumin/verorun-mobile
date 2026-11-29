# Tarka 投研移动端重构方案 v1.3

**日期**：2026-11-26　**范围**：`verorun-mobile`（PWA + Android 壳）/ `verorun-code`（网关与官网 auth-center）/ `verorun-workplace`（桌面真源）
**一句话**：移动端不是桌面端的缩略版，而是「三分钟闭环」的第二块屏——看结论、选标的、发起研判、收产物与邮件。桌面 40+ 页面里，只接 6 个动作。
**v1.1 增量**：吸收桌面 11-26 的柔性信号、异步任务化、多邮箱、中继外挂；逐条依据见 `tarka-mobile-desktop-delta-20261126.md`。
**v1.2 增量**：补齐移动端两项原生能力（配对、本地语音）与「桌面端不可达」连接态；依据见 `tarka-mobile-connectivity-voice-20261126.md`。
**v1.3 增量**：补齐「设置中心 + tarka.cn 云端账户 + 中继登录 + 上传/缓存/安全」；连接模型从「设备单层」升级为「云端会话 + 中继票 + 设备 token」三层；依据见 `tarka-mobile-settings-account-relay-20261126.md`。

---

## 0. 三条结论

1. **真源已经够用**。投研数据全部在 `plugins/stock_analysis` 的 `/admin/stock-analysis/api/*`，移动端不需要新造数据层，只需要一层薄 BFF。
2. **权限不能放大**。现有 `dev_` 设备 token 的 scope 只有 5 个前缀，新能力全部走 `/m/api/*`，不把 scope 扩到 `/admin/stock-analysis`。
3. **界面按「一天三次」重排**。首屏回答「今天该看什么」，个股页回答「这只能不能碰」，分析页回答「我的任务跑到哪了」。

**前提假设**（不成立的话方案要改）：一台桌面实例绑定一台手机、单用户；行情仅个人研究使用，商用再分发另行评估；手机不做交易与合规审批。

---

## 1. 现状审计（以代码为准，不猜）

### 1.1 移动端已有的真实能力

| 能力 | 入口 | 真实契约 | 判断 |
| --- | --- | --- | --- |
| 设备配对 | 6 位码 / 扫码 | `POST /m/pair/claim` → `POST /m/auth/challenge` → `/m/auth/verify`；Ed25519 私钥不可导出；`instance_id` 双向比对；扫码与配对均要求安全上下文，raw http 只能浏览 | 能力完整，**主路径改 6 位码** |
| 品牌与实例 | 启动 | `GET /m/brand`、`/m/instance`、`/m/manifest.webmanifest`（动态生成） | 完整，保留 |
| 对话 | 主界面 | `POST /admin/agent-matrix/chat/stream`；`run_start` / JSON 字符串正文 / `[DONE]`；取消 `POST /agent/cancel` | 完整，保留 |
| 附件投递 | 回形针 | `POST /admin/agent-matrix/files/upload` → 桌面 `outputs/inbox/`；`GET /admin/agent-matrix/files/raw` | 完整，保留 |
| 产物 | 菜单 | `GET /admin/agent-matrix/api/deliverables`、`/text`、`/sheet`、`/preview/<fmt>`、`/download/<fmt>` | 完整，保留 |
| 邮件 | 菜单 | `GET /m/mail/inbox`、`/m/mail/<uid>`、`/m/mail/attachment/...`；`/m/mail/send` 墓碑 404 | 只读，符合定位 |
| 语音输入 | 麦克风 | Vosk WASM + 43MB 中文模型，本地推理、录音不上传；APK 可把模型打进 `assets/asr/` | 能力完整，**不能被 `/m/asr/info` 闸死** |
| 连接态 | 顶栏/横幅 | 启动时 `home → relay` 各探 800ms；失败 `runtime.offline`；只有 `online` 事件，不重新探测 | **只判一次，必须重做** |
| 离线壳 | Service Worker | 只缓存 `/m/` 壳；`/admin/**` 不进缓存 | 完整，保留 |

**真正的问题不是缺功能，是骨架**：全部能力塞在一个 95KB 的 `app.js` 里，只有「聊天流 + 一个三页签弹层」，没有路由、没有数据层、没有分级缓存。首页即对话页，投研信息只能靠问。这是结构问题，不是加页面能解决的。

### 1.2 桌面端真实接线（只列与移动相关的部分）

| 域 | 桌面入口（真实文件） | 真实端点（节选） | 数据底座 | 移动判定 |
| --- | --- | --- | --- | --- |
| 投研总览 | `pages/stock/StockOverviewV3.tsx` | `/api/market`、`/api/watchlist`、`/api/batch/results`、`/api/signals/today`、`/api/alerts/events`、`/api/jobs`、`/api/gateway/health`、`/api/system/throughput`、`/api/agents/runtime`、`/api/sectors` | stock_analysis 插件 + agent_matrix | **聚合为 1 屏** |
| 个股工作台 | `StockWorkbenchV3.tsx` | `/api/kline`（8 周期）、`/api/intraday`、`/api/quotes`、`/api/quote/depth`、`/api/quote/ticks`、`/api/fundamental-detail`、`/api/moneyflow`、`/api/consensus`、`/api/constants` | stock_analysis | **两层详情，折叠** |
| 自选与信号 | `WatchlistSignalsV3.tsx` | `/api/watchlist`、`/api/quotes`、`/api/signals/today?latest_per_symbol=1&all_dates=1`、`/api/batch/run` | stock_analysis | **独立 Tab（7 档列）** |
| 告警 | `AlertsCenterV3.tsx` | `/api/alerts`、`/api/alerts/events`、`/api/alerts/schema`；SSE `/api/events` | stock_analysis | **列表 + 推送** |
| AI 研报 | `ResearchReportV3.tsx` | `POST /api/research/report`、`GET /api/research/report/<job>`、`POST .../deliverable`、`/api/export/pptx` | stock_analysis + agent_matrix 交付物 | **发起 + 进度 + 存产物** |
| 深度分析 | `StockDetailPage.tsx` | `POST /api/jobs`（scope=full\|technical\|fundamental\|sentiment）、`GET /api/jobs/<id>`、`POST /api/discuss`；**已弃用同步 `/api/analyze`** | stock_analysis | **发起 + 轮询结果** |
| 任务中心 | `JobAlertCenter.tsx` | `/api/jobs`、`/api/jobs/<id>`、`/api/batch/results` | stock_analysis | 合入「分析」 |
| 知识/研报库 | `pages/knowledge/*`、`stock/ResearchKB.tsx` | `/api/kb/docs`、`/api/kb/search`、`/api/kb/qa`、`/api/kb/stats`；`/admin/content-factory/*`（研报库，另一插件） | stock_analysis / content_factory | **产物 + 知识库；研报库 P2** |
| 交付物 | `services/deliverablesApi.ts` | `/admin/agent-matrix/api/deliverables`（list/text/sheet/preview/download） | agent_matrix | **直接复用** |
| 邮件 | `pages/mail/MailCenter.tsx` | `/admin/email/settings\|inbox\|read\|send\|sent\|drafts\|folders\|batch\|accounts` 等 13 个 | email 插件（IMAP/SMTP） | **只读 4 个（inbox/read/attachment/accounts）** |
| 对话 | `pages/chat/ChatPage.tsx` | `/admin/agent-matrix/chat/stream`、`/agent/cancel`、`/files/*` | agent_matrix | **已有，增上下文引用** |
| 板块/宏观 | `MacroEDBV3.tsx`、`/api/sectors` | `/api/macro`、`/api/macro/catalog`、`/api/sectors` | stock_analysis + FMP | 暂缓（指数已够） |
| 回测 | `BacktestLab.tsx` | `/api/backtest`、`/api/backtest/factors` | stock_analysis | **不接**（重交互） |
| 组合 | `PortfolioAnalysis.tsx` | `/api/portfolio/analyze` | stock_analysis | P2（需录持仓） |
| 合规 | `ComplianceCenter.tsx` | `/api/compliance/check\|audit\|approvals\|silence` | stock_analysis | **不接**（审批留桌面） |
| 交易台 | `TradeDeskV3.tsx` | `/api/trade/account\|positions\|orders\|order` | 券商通道 | **不接**（资质 + 法务） |
| 龙虎榜/股东 | `LhbPanel`、`HolderPanel` | `/api/lhb/*`、`/api/holders/*` | stock_analysis | P2（详情折叠） |
| 数据源配置 | `ProviderConfigPage.tsx` | `/api/providers`、`/credentials`、`/test` | stock_analysis | **不接**（配置留桌面） |
| 本机专属 | Electron 主进程 | 终端、SSH、浏览器自动化、本地核心托管、文件编辑器 | 仅本机 | **物理不可移动** |
| 诊断/管理 | 多插件 | 进化、神经中枢、工作流、Agent Studio、插件市场、提示词 | 多插件 | **不接**（诊断/管理） |

### 1.3 十一条硬约束（方案必须绕开的坑）

1. **scope 白名单**：`shared/device_token.py` 的 `ALLOWED_SCOPE` 只有 `/m/`、`/admin/agent-matrix/chat/`、`/admin/agent-matrix/agent/`、`/admin/agent-matrix/files/`、`/admin/agent-matrix/api/deliverables`。设备 token 打不到 stock 插件；但所有新端点放在 `/m/api/*` 下会自动落进 `/m/` 前缀，不需要改白名单。
2. **插件权限是读写分离的**：`_require_perm("stock.read")` 覆盖行情/信号/K 线，`stock.write` 才允许 `/api/jobs`、`/api/research/report`、`/api/discuss`、`POST /api/watchlist`；且各自带限流（jobs 10/60s、research 5/60s）。
3. **交付物鉴权走 agent_matrix 的 dev_ 分支**：`_require_admin()` 识别 `dev_` 前缀 + scope，这是移动端现在唯一能直接读的业务数据。
4. **邮件只读是墓碑**：`/m/mail/send` 显式 404，不是「没实现」。要回复必须新增路由并过产品 + 安全评审。
5. **内核是 waitress 单进程**：桌面端注释里有实测——20 个并发请求要 12～25s。移动端绝不能首屏 fan-out 8 个请求。
6. **SSE 当前只存在于 Electron 主进程**：`electron/services/event-stream.ts` 连 `/api/events`，PWA 里没有 `window.api`。
7. **配对是付费闸**：`/m/pair/code` 未授权会 403 `mobile_requires_paid`；配对码 2 分钟、token 30 天、握手 token 1 天。
8. **零硬编码**：品牌色/文案全部来自 `/m/brand` + i18n；`src/` 即产物，`npm run sync` 拷进核心仓 `admin/static/mobile/`。
9. **局域网 http 下既不能扫码，也不能配对**：`getUserMedia` 只在安全上下文可用；`ensureKeypair()` 还要求 `crypto.subtle`，raw `http://IP` 页面连 6 位码配对都做不了。真实路径只有 HTTPS 网关 / 中继 / APK；6 位码是这些安全来源上的主路径。
10. **语音是本地能力，但被远端 info 闸住**：`initAsr()` 依赖 `/m/asr/info`；APK 内置模型只在 `HOME_HOST` 下被 `shouldInterceptRequest` 命中。桌面不可达时，麦克风不应消失。
11. **连接态只判一次**：`runtime.offline` 只在 boot/手动重试赋值，会话中途 fetch 失败不翻转；`online` 事件只隐藏横幅不探测；`index.html` 还有两个 `id="offline"`。

### 1.4 桌面 11-26 增量（本版已吸收）

| 增量 | 桌面依据 | 对移动端的影响 |
| --- | --- | --- |
| 7 档柔性信号 | `services/flexSignal.ts`、`FlexSignalGauge.tsx`、`todaySignals.direction_score` | 自选/首页用 8px 紧凑刻度条；详情用横向七档尺；不再只用买/持/卖 |
| 异步任务化 | `StockDetailPage` 已把 3 个同步 `fetchAnalyze` 换成 job + 2s 轮询 | 移动端禁用 `/api/analyze`，统一 `/m/api/analysis/jobs` |
| 总览「一主五辅」 | `v3-g6-hero`、工具行外移、指数卡 auto-fit | 首页只保留一个主卡，不加一排小指标 |
| 中继外挂 | `local-core-manager` 拉起 `relay_agent.py`，pair payload `relay` 优先 | 配对主路径改 6 位码，连接层按 bases 自动降级 |
| 多邮箱 | `fetch_inbox(account_id=…)`；`mobile_mail` 尚未透传 | 新增 `/m/mail/accounts` 与 `account_id`，否则只能看第一个账户 |
| 精度披露 | `derived`、低置信空心、估值不给方向分 | 老数据派生分必须标注，不能伪装连续分 |

**不照搬**：半环仪表、6 卡密度、热力图、进页自动发 3 个任务。完整取舍与验收补充见增量评审文档。

### 1.5 本轮补齐：配对、语音、断连

- **配对**：保持 Ed25519 + `instance_id` 双向比对；UI 改成「6 位码主路径，扫码只在 HTTPS/中继显示」，地址折叠到高级；raw `http://IP` 页面直接说明“需 HTTPS 网关/中继”，不展示必然失败的配对；只有 401/吊销/实例不符才回配对页，网络失败不算。
- **语音**：Vosk + 43MB 中文模型本地推理、录音不上传；APK 可内置 `assets/asr/`。重构要把「可用性」与 `/m/asr/info` 解耦（info → 缓存 → 包内 manifest），断连时仍可转文字，发送按钮禁用但保留草稿。
- **断连**：从单一 `offline` 布尔升级为五态机：`ok / browser_offline / desktop_unreachable / plugin_degraded / auth_invalid`；全局横幅写「桌面端未连接 + 最后同步 + 重试」，首屏出缓存角标，写操作就地禁用；中途 fetch 失败立即翻转，恢复必须重新探 `/m/instance`。

详细审计、文案与验收见 `tarka-mobile-connectivity-voice-20261126.md`。

### 1.6 本轮补齐：设置中心、云端账户与中继登录

- **设置入口**：现有顶栏「三」只打开 `#sheet` 的 7 个快捷项，没有设置页。改为「三」/头像进入全屏设置中心：账户卡、快捷动作、账户与订阅、连接与配对、文件与存储、安全与风险、通知与偏好、帮助与关于；设置内搜索只过滤设置项，全局搜索另设入口。
- **两套登录不是一套**：现有 `/admin/login` 的 `sso_token` 只证明「这台桌面的管理员」；移动端要经 `tarka.cn` 中继连本地桌面，必须接官网 auth-center 账户（手机号/邮箱/密码，`.tarka.cn` SSO cookie）。账户只负责「是谁、有无权益、能连哪台、发中继票」，不替代设备绑定。
- **三层凭据**：云端会话（7 天，只发官网域）→ 中继票（60s，绑 `user_id + instance_id`，中继校验后剥离）→ 设备 token `dev_`（30 天，只发桌面内核）。云端 JWT 绝不转发桌面；`dev_` 绝不当官网登录态。
- **账户↔实例映射**：桌面 `relay_agent` 上报 `deployment_code + instance_id` 到 `/api/mobile/instance/heartbeat`；auth-center 用 `deploy_codes.user_id` 反查归属，写 `mobile_instances`；手机登录后只看到自己的实例。老用户可用部署码认领，避免重复付费。
- **中继第一次有用户闸**：`POST /api/mobile/relay/ticket` 签发 60s 票；`mobile_relay.py` 校验签名/过期/`iid` 一致，失败 401/403，票不落日志、不透桌面；桌面仍按 `dev_` 二次校验。
- **文件上传**：现有回形针 + 25MB + `outputs/inbox/` 链路保留；新增上传队列（进度/取消/重试/超限预检）与「我的上传」（只读列表/预览/下载）。服务端 `/files/list` 无删除能力，手机端不做删除承诺。
- **清缓存**：分「轻/标准/深度」三级，**永远不动 binding 与 Ed25519 私钥**；解绑是独立危险动作。语音模型 43MB 单列，可单独删。
- **搜索**：新增全局搜索（标的/产物/文件/邮件/会话，BFF 聚合，限 10 条/类），设置页内只做本地过滤；不跨账号、不跨实例。

完整接线、端点、页面与验收见 `tarka-mobile-settings-account-relay-20261126.md`。

---

## 2. 取舍：哪里最热

### 2.1 热区评分（频次 × 决策价值 × 手机可行性）

| 能力 | 每日频次 | 决策价值 | 手机可行性 | 结论 |
| --- | --- | --- | --- | --- |
| 投研总览 | 5 | 5 | 5 | **P0 首屏** |
| 自选 + 信号 | 5 | 5 | 5 | **P0 Tab** |
| 个股详情 | 4 | 5 | 4 | **P0/P1** |
| 对话（Athena） | 4 | 5 | 5 | **P0 Tab** |
| 产物/文档 | 4 | 4 | 5 | **P0 Tab** |
| 邮件 | 2 | 3 | 5 | **P1 角标** |
| 告警 | 4 | 5 | 5 | **P1 推送** |
| AI 研判 / 研报 | 3 | 5 | 4 | **P1** |
| 组合 | 2 | 4 | 3 | P2 |
| 宏观 / 板块 | 2 | 3 | 4 | 暂缓 |
| 回测 | 2 | 4 | 2 | 不接 |
| 合规 / 交易 | 1 | 3 | 1 | 不接 |

评分为经验判断（依据桌面端导航首区、首屏卡片与每日使用节奏），不是线上埋点；移动端上线后用「打开次数 / 任务发起数 / 文档预览数」三项校准。

### 2.2 接与不接

**接**：总览、自选、个股、分析（研判/对辩/研报）、产物/知识库、邮件、告警、对话、搜索。

**暂缓**：宏观 EDB、板块热力、龙虎榜、股东、组合分析、研报库（content_factory）。

**不接，且永久留在桌面**：

- **本机专属**：终端、SSH、浏览器自动化、本地核心托管、文件编辑器——离开那台电脑就不成立。
- **管理配置**：数据源 Key、插件市场、Agent Studio、提示词、模型路由——改错一次代价远大于手机上的便利。
- **重决策**：回测参数、合规审批、实盘下单——需要大屏、留痕与资质。

---

## 3. 界面：5 Tab + 12 屏 + 设置中心

### 3.1 信息架构

```
登录 / 配对（新增云端账户 + 设备配对）
└─ 主壳（5 Tab）
   ├─ 全局        连接态横幅：桌面未连接 / 手机无网 / 插件故障 / 登录过期；缓存角标 + 重试
   ├─ 首页        总览：指数 / 今日研判 / 自选 5（含 8px 信号条）/ 进行中 / 最新产物 / 未读邮件
   ├─ 自选        搜索 / 筛选（看多·中性·看空 / 告警）/ 列表（信号+置信度一行）/ 加自选
   │   └─ 个股    报价 → 图（分时·日K·周K）→ 横向七档尺 + 驱动因子 → 资金·财报（估值分位）·预期
   ├─ 对话        Athena 会话 + 上下文引用（当前标的 / 当前研报 / 当前邮件）+ 本地语音输入 + 附件上传
   ├─ 分析        新建（AI 研判 / 多空对辩 / AI 研报）/ 运行中 / 历史 / 结果
   └─ 文档        产物 / 知识库 / 邮件附件 / 我的上传 → 预览 → 下载 / 转存
顶栏「三」/头像 → 设置中心
   ├─ 账户卡（昵称 / 套餐 / 登录态）
   ├─ 快捷：新对话 / 产物 / 文件 / 邮件
   ├─ 账户与订阅：资料 / 订阅权益 / 订单发票 / 兑换码 / 退出登录
   ├─ 连接与配对：桌面状态 / 实例 / 重新配对 / 解除绑定 / 诊断
   ├─ 文件与存储：我的上传 / 上传队列 / 离线缓存 / 清缓存 / 占用
   ├─ 安全与风险：登录设备 / 应用锁 / 隐私 / 风险揭示 / 注销
   ├─ 通知与偏好：告警 / 邮件 / 任务 / 免打扰 / 语言 / 默认邮箱
   └─ 帮助与关于：手册 / 反馈 / 诊断 / 版本 / 许可
```

### 3.2 关键四屏线框

```
┌ 首页 ────────────────────────────┐   ┌ 个股 688981 ───────────────────┐
│ TARKA 投研        ● 已连接   ◉   │   │ ←  中芯国际 688981    +2.11%   │
│                                  │   │ 52.80   开 51.90  高 53.10     │
│ 上证 3412.55 +0.62%              │   │ ┌ 分时曲线 ────────────────┐   │
│ 深证 10876.2 -0.31%              │   │ │        ╱╲    ╱╲          │   │
│ 创业板 2198.4 +1.05%             │   │ │   ╱╲  ╱  ╲╱    ╲         │   │
│                                  │   │ └──────────────────────────┘   │
│ 今日研判   买 12 · 持 34 · 卖 5  │   │ 分时 | 日K | 周K              │
│ ▓▓▓▓░░░░░░░░▓▓                   │   │ PE 42.1  PB 3.8  换手 2.1%     │
│                                  │   │ 量比 1.32                      │
│ 自选 5                           │   │ ┌ AI 研判  买 84% ─────────┐   │
│ 600519 贵州茅台 1682.0 +1.24%    │   │ │ 趋势突破 + 量能配合      │   │
│ 300750 宁德时代  189.3 -0.86%    │   │ │ 风险：板块拥挤度偏高     │   │
│ 688981 中芯国际   52.8 +2.11%    │   │ └──────────────────────────┘   │
│                                  │   │ 资金 | 财报 | 一致预期         │
│ 运行中  AI 研报 64% ▓▓▓▓▓░░      │   │ ┌──────────────────────────┐   │
│ 最新产物  中芯国际深度研报.md     │   │ │ 加自选   发起研判   问 Athena│  │
│ 未读邮件  2                      │   │ └──────────────────────────┘   │
└──────────────────────────────────┘   └────────────────────────────────┘

┌ 分析 ─────────────────────────────┐  ┌ 文档 ────────────────────────────┐
│ 新建研判                          │  │ 产物 | 知识库 | 邮件附件          │
│ ┌ AI 研判 ┐┌ 多空对辩 ┐┌ AI 研报┐│  │ 中芯国际深度研报.md   11-26 1.2MB │
│ │ 2 分钟  ││ 4 轮     ││ 3 分钟 ││  │ 自选周报.xlsx         11-25 84KB  │
│ └─────────┘└──────────┘└────────┘│  │ 收盘复盘.pptx         11-25 3.1MB │
│                                  │  │                                  │
│ 运行中                            │  │ 预览：md 本地渲染 / pdf 内嵌      │
│ 中芯国际 · AI 研报   64% ▓▓▓▓░░   │  │ xlsx/pptx → 后端转 PDF            │
│                                  │  │ 202 转换中 · 503 改下载           │
│ 历史                              │  │                                  │
│ 贵州茅台 · 对辩 · 已完成 11-26    │  │                                  │
│ 宁德时代 · 研判 · 已完成 11-25    │  │                                  │
└──────────────────────────────────┘  └──────────────────────────────────┘
```

### 3.3 设计规范

- **色彩**：底色 `#060D1A`，卡片 `#0D1B2E`；主色由 `/m/brand` 注入（tarka 现值 `#0086C9`）；**A 股红涨绿跌**（涨 `#F5484F`、跌 `#1FBF83`、中性 `#5F7593`），不跟随欧美习惯。
- **信号色带**：7 档（±0.10 / ±0.33 / ±0.67），全部实色向中性灰过渡，**禁止红绿直接插值**（会在 0 分附近混出橄榄灰）；越靠端档越沉（端档 88% 色 + 12% 灰），中性带固定 12% 灰。
- **信号形态**：列表用 8px 紧凑刻度条（轨道高 8、圆角 4、中线 2、填充最小 3、数值 10px 等宽）；详情用 14px 横向七档尺，**不做半环**。
- **字号**：11 辅助 / 13 正文 / 15 标题 / 22 价格 / 28 首屏数字；数字统一 `tabular-nums`，避免跳动。
- **栅格**：8pt；卡片圆角 12；列表行 52～56；底部 Tab 56 + 安全区；主操作永远落在拇指区。
- **密度**：最多三列；表格一律改「键值行」，不做横向滚动。
- **图表**：手机只保留分时 + 日K/周K；桌面那 13 行指标矩阵、五档、逐笔默认折叠。指数 30 日迷你线不进首屏（会多 3 个请求），放市场二级页。
- **状态必须可解释**：骨架屏、空态（写清原因）、生成中、待配置（`needs_config`）、缓存（`stale` 角标 + 最后同步）、连接态（见下）。
- **连接态提示**：`desktop_unreachable` 用琥珀色常驻横幅，主文案「桌面端未连接」，副文案「最后同步 09:31 · 直连/中继均未响应」，右侧「重试」；`browser_offline` 才说「手机没有网络」；`auth_invalid` 才红并跳配对。断连时数值降透明度、写操作置灰，**不自动消失、不误跳配对**。
- **语音标识**：麦克风旁边常驻「本地」小标；首次加载显示真实进度与「录音不上传」；断连时识别完提示「文字已保留，桌面端恢复后可发送」。
- **一次只做一件事**：每个屏只有一个主 CTA；危险动作（删除产物、解绑）二次确认。

---

## 4. 接线方案（核心）

### 4.1 四条链路，身份与数据分开

```
PWA (手机)
  │  ① 云端会话（.tarka.cn cookie）   ② 中继票 60s        ③ Authorization: Bearer dev_…
  ├── A. 账户链路（新增）  tarka.cn /api/mobile/session|instances|relay/ticket
  ├── B. 中继链路（新增闸） agent.tarka.cn /relay/i/<iid>/…  → relay_agent → 内核
  ├── C. 移动 BFF（新增）  /m/api/*        ← 个股/分析/文档/设置聚合
  └── D. 设备/会话（已有）  /m/brand /m/instance /m/pair/* /m/auth/* /m/mail/*
                                   │
                                   │ 内部票据（10s，同进程）
                                   ▼
                     /admin/stock-analysis/api/*   （插件真源，40+ 路由）
```

**为什么不让手机直连 stock 插件**：设备 token 一旦扩到 `/admin/stock-analysis`，等于把「配对一台手机」升级成「拿到全套管理员投研接口」，包括交易、合规、数据源凭据。BFF 的价值就是把权限收窄在 20 多个只读端点 + 4 个写动作上。

**为什么中继票不替 `dev_`**：中继票只证明「这个云端账号此刻允许走这条通道」，拿不到设备私钥；`dev_` 才证明「这台手机被这台桌面授权」。两者都过才出数据，任何一层失守都不至于全开。

### 4.2 BFF 六条规则

1. **鉴权**：`dev_` token → 验签 → 查 binding 是否 revoked → 按 `method + path` 查白名单 → 签发 10 秒内部票据（`is_admin=false`，`permissions` 仅按需给 `stock.read` / `stock.write`）。
2. **信封统一**：`{ok, data, error, meta:{ts, stale, source, degraded[]}}`；上游插件的 `{ok,data,error,meta}` 原样保留，不二次包装。
3. **裁剪**：只回移动要用的字段。`kline` 的 13 行矩阵、`batch/results` 的 `payload`、`deliverables` 的完整索引都不下发。
4. **聚合**：首屏只打一个 `/m/api/overview`；内部最多 4 个子请求、每个 8 秒超时，缺一段只置 `degraded`，不整页失败。
5. **缓存**：GET 一律 `ETag` + `Cache-Control: private, max-age=<TTL>`；客户端做 stale-while-revalidate。行情 15s、信号 60s、产物 60s、K 线 5min、财报 10min。
6. **限流与审计**：每 binding 60 req/min、突发 20；写操作落审计（binding_id、action、symbol、结果），日志里不出现 token。

### 4.3 端点契约（[新] = 本方案新增，[复用] = 已存在）

> 下表的「真源」中，`/api/*` 均指 `/admin/stock-analysis/api/*`；交付物相关指 `/admin/agent-matrix/api/deliverables`。

#### 概览与能力

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/m/api/capabilities` [新] | GET | — | `plugin_manager.is_enabled` + email 配置 | `{stock, mail, kb, push, edition}` | 10min | 缺插件 → 对应 Tab 隐藏 |
| `/m/api/overview` [新] | GET | `symbols?`（默认自选前 8） | market / watchlist / quotes / signals/summary / jobs / deliverables / mail | 指数 3、自选 5、信号构成 + 7 日趋势、运行中 3、产物 3、未读 2、连接质量 | 15s | 分段 `degraded` |
| `/m/api/market` [新] | GET | — | `/api/market` | 三大指数 `{symbol,name,price,change_pct}` | 30s | 单指数失败不阻塞 |
| `/m/api/search` [新] | GET | `q`, `limit≤10` | `/api/search` | `{items:[{symbol,name}], ready, warming}` | 1min | warming → 「标的库初始化中」 |

#### 行情与个股

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/m/api/watchlist` [新] | GET | `all_dates=1`（默认） | `/api/watchlist` + `/api/quotes` + `/api/signals/today?latest_per_symbol=1&all_dates=1` | 每行 `{symbol,name,price,change_pct,signal,confidence,directionScore,divergence,drivers,labelKey,derived,at}` | 15s | 报价失败保留信号行；老数据无方向分 → 派生并标 `derived` |
| `/m/api/watchlist` [新] | POST / DELETE | `symbol` | `POST/DELETE /api/watchlist`（需 `stock.write`） | `{symbol}` | — | 409 已存在；写审计 |
| `/m/api/stock/{symbol}/brief` [新] | GET | — | quotes + 60 日 K + 最新 signal + consensus 摘要 | `{quote, trend[], signal, consensus}` | 15s | 缺失段置 `null` |
| `/m/api/kline` [新] | GET | `symbol, period=daily\|weekly\|60m, adjust=hfq, limit≤250` | `/api/kline` | `bars + basis + 3 个指标摘要`（去掉 13 行矩阵） | 5min | 501/503 → 该周期置灰 |
| `/m/api/intraday` [新] | GET | `symbol, days=1` | `/api/intraday` | `points, prev_close, period` | 30s | 双源失败 → 502 空态 |
| `/m/api/stock/{symbol}/depth` [新] | GET | — | `/api/quote/depth` | 五档买卖 | 15s | 404 → 「未开盘/无挂单」 |
| `/m/api/stock/{symbol}/ticks` [新] | GET | `limit≤30` | `/api/quote/ticks` | 逐笔 30 条 | 15s | 404 → 空态 |
| `/m/api/stock/{symbol}/fundamental` [新] | GET | `periods≤8` | `/api/fundamental-detail` | 四表各 4 期、摘要指标 | 10min | 404 → 「数据源未配置」 |
| `/m/api/stock/{symbol}/moneyflow` [新] | GET | `days≤10` | `/api/moneyflow` | 近 N 日净流入 | 5min | 404 → 空态，不报红 |
| `/m/api/stock/{symbol}/consensus` [新] | GET | — | `/api/consensus` | 年度 EPS 预测 + 机构数 | 10min | 404 → 「无分析师覆盖」 |

#### 信号、告警与事件

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/m/api/signals/summary` [新] | GET | `days=14` | `/api/signals/summary` | `days[], radar, top5[{symbol,directionScore,kind}], total` | 60s | 空 → 「今日无信号」 |
| `/m/api/signals/today` [新] | GET | `limit≤100, latest_per_symbol=1, all_dates=1` | `/api/signals/today` | 每标的最新一条；`{signal,confidence,directionScore,divergence,drivers,labelKey,derived,at}` | 30s | 空 → 「当日无新信号，显示最近研判」 |
| `/m/api/alerts` [新] | GET | `status?` | `/api/alerts` | 规则 + 触发次数 | 60s | — |
| `/m/api/alerts/events` [新] | GET | `limit≤50` | `/api/alerts/events` | 事件流 | 30s | — |
| `/m/api/events` [新] | GET (SSE) | `topics=alerts,jobs`、`Last-Event-ID` | `/api/events` | `alert.triggered` / `job.*` | — | 断线重连；30s 轮询兜底 |

#### 分析与研报

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/m/api/analysis/jobs` [新] | POST | `kind=analyze\|discuss\|research`, `scope=full\|technical\|fundamental\|sentiment`, `symbol`, `force`, `Idempotency-Key` | `POST /api/jobs`、`/api/discuss`、`/api/research/report`（需 `stock.write`）；**禁止同步 `/api/analyze`** | `{job_id,status,reuse}` | — | 403 → 明确「无写权限」 |
| `/m/api/analysis/jobs/{id}` [新] | GET | — | `GET /api/jobs/<id>`；research 走 `/api/research/report/<id>` | `{status,pct,result?}`；result 含 `flex{score,confidence,divergence,labelKey,derived}`，理由截 3 条、drivers 截 3 个 | 不缓存 | 404 → 「任务不存在」 |
| `/m/api/analysis/jobs` [新] | GET | `limit≤20` | `/api/jobs` | 历史任务列表 | 30s | — |
| `/m/api/analysis/jobs/{id}/deliverable` [新] | POST | — | `POST /api/research/report/<id>/deliverable` | 交付物 id | — | 仅 research；重复登记幂等 |

#### 文档、知识库与邮件

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/m/api/docs` [新] | GET | `type=deliverable\|kb`, `symbol?` | `/api/deliverables`、`/api/kb/docs` | `{items:[{id,title,formats,published_at,size,symbol}]}` | 60s | 插件停用 → 503 空态 |
| `/m/api/docs/{id}/text` [新] | GET | — | deliverable `/text` | md 正文 | 5min | 404 → 空态 |
| `/m/api/docs/{id}/preview/{fmt}` [新] | GET | `fmt=pdf` | deliverable `/preview/<fmt>` | PDF 流 | 10min | 200/202/503 三态 |
| `/m/api/docs/{id}/download/{fmt}` [新] | GET | `fmt=md\|xlsx\|pptx` | deliverable `/download/<fmt>` | 文件流 | — | 404 |
| `/m/api/kb/search` [新] | GET | `q`, `symbol?`, `top_k≤10` | `/api/kb/search` | 命中片段 | 1min | 503 → 「知识库不可用」 |
| `/m/mail/accounts` [新] | GET | — | email 插件 `list_accounts` | `{items:[{id,name,email,is_default}]}`；**绝不回 smtp_pass** | 5min | 未配置 → 空数组 |
| `/m/mail/inbox` [复用] | GET | `page, per_page≤50, keyword, account_id?` | email 插件 `fetch_inbox(..., account_id)` | `{items, total, account_id}` | 60s | 422 `needs_config` |
| `/m/mail/{uid}` [复用] | GET | `account_id?` | `read_email` | 正文 + 附件 | 不缓存 | 422 |
| `/m/mail/attachment/...` [复用] | GET | `account_id?` | `get_attachment` | 文件流 | — | 422/404 |
| `/m/api/mail/unread` [新] | GET | `account_id?` | 最近一页未读计数（近似） | `{unread,approximate:true,account_id}` | 60s | 精确计数需插件补 UNSEEN（P2） |

> **UID 作用域**：邮件 UID 只在单个账户内唯一，切换账户必须同时切 `account_id`，详情/附件/已读都必须带同一账户，否则会串信。

#### 账户、设置与搜索

| 端点 | 方法 | 关键入参 | 真源 | 返回（裁剪） | TTL | 降级 |
| --- | --- | --- | --- | --- | --- | --- |
| `/api/mobile/session` [新] | GET | — | auth-center `user/profile` + `user_subscriptions` | `{account,instances,entitlement}` | 不缓存 | 401 `login_required` |
| `/api/mobile/instances` [新] | GET | — | `mobile_instances`（`deploy_codes.user_id` 映射） | `{items:[{instance_id,display_name,relay_online,last_seen}]}` | 30s | 空数组不是错误 |
| `/api/mobile/instances/claim` [新] | POST | `deployment_code` | `deploy_codes` | `{instance_id,display_name}` | — | 404/409 |
| `/api/mobile/instances/{iid}` [新] | DELETE | — | `mobile_instances` | `{ok}` | — | 仅本人 |
| `/api/mobile/relay/ticket` [新] | POST | `instance_id` | auth-center 签发 60s JWT | `{ticket,relay_base,exp}` | 不缓存 | 403 `not_entitled`；409 `instance_offline` |
| `/api/mobile/instance/heartbeat` [新] | POST | `deployment_code,instance_id,relay_url,ts,sig` | 桌面 `relay_agent` 上报 | `{ok,user_id}` | — | 401/404 |
| `/m/api/settings/summary` [新] | GET | — | account + subscription + connection + storage | 设置首页一次拿全 | 30s | 缺段 `degraded` |
| `/m/api/settings/storage` [新] | GET | — | 本地估算 + `/files/list` 汇总 | `{local,server}` | 不缓存 | — |
| `/m/api/settings/storage/clear` [新] | POST | `scope` | 前端白名单 | `{freed}` | — | **不动 binding/私钥** |
| `/m/api/settings/diagnostics` [新] | GET | — | route/latency/version | 脱敏诊断 | 不缓存 | — |
| `/m/api/search` [新] | GET | `q,scope,limit≤10/类` | 标的/产物/文件/邮件/会话 | 分组结果 | 1min | 单组失败不整页失败 |

> 账户/中继票属于官网域，不要塞进 `/m/api/*` 的 `dev_` 守卫；否则「未配对但已登录」的用户连订阅页都打不开。

#### 连接、文件与推送

| 端点 | 方法 | 关键入参 | 真源 | 返回 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `/m/instance` [复用] | GET | — | 内核 | `instance_id, form, version` | 握手比对 |
| `/admin/agent-matrix/chat/stream` [复用] | POST | `message, history, attachments` | agent_matrix | SSE | 已有 |
| `/admin/agent-matrix/files/upload` [复用] | POST | `file` | 桌面 `outputs/inbox/` | `{rel_path,kind}` | 已有 |
| `/admin/agent-matrix/files/list\|raw\|sheet\|preview/pdf` [复用] | GET | `path` | 桌面工作区 | 列表/文件/网格 | 已有 |
| `/m/api/health` [新] | GET | — | gateway/health + 本地探活 | `{route,latency_ms,providers_degraded}` | 30s |
| `/m/api/push/subscribe` [新 P2] | POST | `endpoint, keys` | 新增订阅表 | `{ok}` | Web Push |

### 4.4 `/m/api/overview` 返回示例（移动端首屏唯一请求）

```json
{
  "ok": true,
  "data": {
    "market": [
      {"symbol": "000001.SH", "name": "上证指数", "price": 3412.55, "change_pct": 0.62},
      {"symbol": "399001.SZ", "name": "深证成指", "price": 10876.21, "change_pct": -0.31},
      {"symbol": "399006.SZ", "name": "创业板指", "price": 2198.44, "change_pct": 1.05}
    ],
    "signals": {
      "days": [3, 5, 7, 12, 9, 14, 11, 8, 6, 10, 13, 9, 7, 5],
      "bands": {"strong_up": 3, "up": 9, "mild_up": 12, "neutral": 34, "mild_down": 8, "down": 4, "strong_down": 2},
      "radar": {"bull": 68, "coverage": 82}
    },
    "watchlist": [
      {"symbol": "600519", "name": "贵州茅台", "price": 1682.0, "change_pct": 1.24,
       "signal": "buy", "confidence": 78, "directionScore": 0.438, "labelKey": "flex.signal.mildUp",
       "divergence": 0.12, "drivers": [{"name": "北向资金", "value": 0.62, "weight": 0.4, "subtitle": "连续 3 日净流入"}], "derived": false}
    ],
    "jobs": [{"id": "sa_9f2", "kind": "research", "symbol": "688981", "pct": 64}],
    "deliverables": [{"id": "dlv_1024", "title": "中芯国际深度研报.md", "fmt": "md", "at": "2026-11-26T09:12:00"}],
    "mail": {"unread": 2, "approximate": true},
    "health": {"route": "direct", "latency_ms": 18}
  },
  "meta": {"ts": "2026-11-26T09:31:22+08:00", "stale": false, "degraded": [], "route": "direct", "latency_ms": 18, "desktop_reachable": true}
}
```

### 4.5 降级语义（必须一一映射，不许都弹红字）

| 上游 | 移动表现 |
| --- | --- |
| 401 binding revoked / 私钥丢失 | 清绑定，回配对页，提示原因（不是「网络错误」） |
| 422 `needs_config` | 空态 + 「去桌面端配置邮箱/数据源」，不报故障 |
| 501 / 503（K 线周期不可用） | 该周期置灰，保留其他周期 |
| `pending: true` / 202（转 PDF 中） | 「转换中，稍后自动刷新」，不塞 iframe |
| 404（无数据 / 未开盘 / 无覆盖） | 空态文案，不弹错 |
| 信号无 `direction_score` | 后端按旧枚举 + 置信度派生，返回 `derived:true`；前端显示派生标 + 「依据有限」气泡 |
| 置信度 < 0.35 | 详情刻度改为空心/虚线，注明「低置信，仅供参考」；列表仍显示档位但不加粗 |
| 估值缺 `data.valuation` | 基本面卡显示 `--`，**不补数字**、不拿 `sa_analysis_result.score` 冒充方向分 |
| 中继不可达 | 按 `bases` 顺序回落局域网；顶部显示「中继」/「直连」，失败才提示换网 |
| 多邮箱某账户失败 | 只降级该账户，默认账户仍可读；切换器标注失败账户 |
| 5xx / 超时 | 保留上一次快照 + `stale` 角标；若为 502/503/504 且非 JSON，升级为 `desktop_unreachable` |
| 手机无网（`navigator.onLine=false`） | 横幅「手机没有网络，检查 Wi-Fi 或流量」；只读缓存 |
| 手机有网、直连与中继都探不通 | 横幅「桌面端未连接 · 最后同步 09:31」；首屏显示缓存；禁止发送/发起任务/加自选 |
| 会话中途断连 | 立即翻转 `desktop_unreachable`；发送禁用、草稿与语音文字保留；恢复后不重配对 |
| 桌面端在线但插件 503 / `needs_config` | `plugin_degraded`：「桌面端在线，投研服务暂不可用」；其他模块正常 |
| `online` 事件 | 不直接隐藏横幅；必须重探 `/m/instance` 且 `instance_id` 一致才恢复 |

### 4.6 写操作白名单（默认只读）

只允许 4 类写动作，全部二次确认 + 审计：

1. `POST /m/api/analysis/jobs`（发起研判/对辩/研报）
2. `POST /m/api/analysis/jobs/{id}/deliverable`（存为产物）
3. `POST/DELETE /m/api/watchlist`（加/移自选）
4. `POST /m/api/push/subscribe`（订阅推送，P2）

> **任务纪律**：研判一律走 job + 2s 轮询（180s 截止），移动端**永远不调用** `/api/analyze`（同步长请求会占满 waitress 单进程，连 `/health` 都被拖死）。同一标的 + 同一 lens 只允许一个在途任务；进详情页先读上次结果，点「重新研判」且 `force=true` 才入队。

**内部票据实现要点**（`verorun-code`）：

- `services/jwt_service.create_token()` 增加可选 `ttl_seconds`（默认不变，向后兼容），移动 BFF 传 10。
- claims：`user_id="mobile-<binding_id>"`、`is_admin=false`、`role="user"`、`permissions=["stock.read"]` 或追加 `"stock.write"`、`app_name="mobile"`。
- 票据只存在服务端内存/请求上下文，**永不回给客户端**；只记录 `jti`。
- 调用方式优先 `app.test_client()` 走同进程 WSGI（不过网卡、不多占一个 socket、不需要处理自签 TLS）；若用回环 HTTP，只允许 `127.0.0.1`。路径白名单固定，禁止把 `path` 透传给上游。
- 写操作加 `Idempotency-Key`（客户端生成）：30 秒内同 key 返回同一 `job_id`，挡住手机连点两次。
- 校验点：`validate_token` 对不存在的 `user_id` 是否会查 `user_token_revoked_at_*`（读 system_config，缺失即过）。上线前必须写一条集成测试。

### 4.7 事件与推送（分两级，别一上来就 SSE）

- **前台**：`/m/api/events` 单连接，`topics=alerts,jobs`，25s 心跳，页面隐藏即断；断线指数退避，30s 轮询兜底。每 binding 最多 1 条流——waitress 线程池经不起多标签页。
- **后台**：Web Push（P2）。桌面端已有告警引擎与 `alert.triggered`，移动端只做「订阅 + 展示 + 点开跳到个股」。iOS 需「添加到主屏幕」后才支持推送，这一点在设置页写明。

### 4.8 文件与产物：复用，不重造

现有 `/admin/agent-matrix/files/*` 与 `/admin/agent-matrix/api/deliverables` 已经在 scope 内，且 `HEAD` 探状态、md 本地渲染、xlsx/pptx 转 PDF、202/503 语义都是踩过坑的成熟实现。移动端只做两件事：

1. 在 `docs` 列表上补「按标的/按日期」分组（BFF 侧聚合，不改前端渲染器）。
2. 把 iframe/`<a>` 里的 `?token=dev_…` 换成一次性签名 URL（P2）。设备 token 出现在 URL 会进访问日志与 Referer，是当前最明显的泄露面。

### 4.9 安全清单

- 不扩 `ALLOWED_SCOPE`；新端点全在 `/m/` 下。
- **三层凭据分离**：云端 `sso_token`（HttpOnly/Secure/SameSite=Lax，域 `.tarka.cn`）只发官网域；中继票 60s、绑 `user+iid`、不落盘不写日志；`dev_` 只发桌面内核。云端 JWT 永不转发桌面。
- **中继第一次有用户闸**：`mobile_relay.py` 校验 `X-Relay-Ticket` 签名/过期/`iid` 一致，剥离后再转发；票缺失 401、非法 403、实例不在账号下 403、实例离线 502。中继仍不落库、不记正文。
- **账户↔实例**：`mobile_instances` 只允许 `deploy_codes.user_id` 的本人认领；手机登录后只返回本人实例；换账号无归属时阻止继续读数据。
- 设备 token 只放 `Authorization` 头；下载改签名 URL，移除 URL 里的 `token`。
- BFF 白名单按「方法 + 路径模板」匹配，不做通配。
- 审计：`user_id / binding_id / action / symbol / status / latency`，不记 token、不记邮件正文、不记文件内容。
- 单机单用户语义不变：换手机必须重新配对；解绑即失效（`revoke_binding`）。
- 账户枚举与爆破：登录失败统一文案；部署码认领失败统一文案；`relay/ticket` 每用户 10/min。
- 数据再分发合规：行情源为腾讯/新浪，财务为 Tushare/AKShare；移动端展示前需确认商用再分发许可（见第 7 节）。

---

## 5. 前端重构方案

### 5.1 技术选型：保留零构建，拒绝上框架

| 选项 | 判断 | 理由 |
| --- | --- | --- |
| React/Vue + Vite | **否** | 引入构建链与 40KB+ 运行时，违背「`src/` 即产物、`npm run sync` 直拷」的仓约定；且核心仓是 Python，不该多一套 Node 构建 |
| 原生 ES Modules 拆分 | **是** | 零依赖、可增量迁移、SW 缓存粒度更细；现有 2500 行 `app.js` 按域拆成 12 个模块 |
| 图表：自绘 Canvas | 分时/迷你线用 | 体积为零，够用 |
| 图表：lightweight-charts | **K 线用** | ~45KB、Apache-2.0、金融图语义完整（十字线、缩放、复权标注） |
| 状态：Zustand/Redux | 否 | 页面级状态 + 一个 `store.js` 足够；跨页共享只有 runtime 与 query cache |

**结论**：继续「零构建 PWA」，但必须模块化、路由化、数据层化。这不是为了技术先进，而是为了在 4G 上把首屏压进 1.5 秒。

### 5.2 目录（重构后）

```
src/
  index.html                 # 只留壳与 5 个 screen 容器
  app.css                    # → styles/tokens.css + components.css + pages.css（同步合并）
  main.js                    # 启动、路由、Tab 壳
  core/
    runtime.js               # binding / route / brand / feature flags
    api.js                   # fetch 封装、single-flight、TTL、SWR、错误语义
    connection.js            # 基址探测 + 五态连接机（ok/browser_offline/desktop_unreachable/plugin_degraded/auth_invalid）
    router.js                # #/home #/watchlist #/stock/:symbol #/analysis #/docs #/settings
    store.js                 # 页面切片 + 订阅
    db.js                    # IndexedDB：快照、离线只读缓存
    cloud.js                 # tarka.cn 会话/实例/中继票；401 login_required 映射
    relay.js                 # X-Relay-Ticket 注入、票过期续签、instance_offline 映射
    upload.js                # 队列/进度/重试/25MB 预检
    storage.js               # 分类统计 + 三级清理（绝不碰 binding/私钥）
    search.js                # 全局搜索聚合 + 最近搜索
    events.js                # SSE / 轮询 / 页面可见性
    i18n.js
  ui/
    shell.js                 # 顶栏 / 底部 Tab / 安全区
    list.js                  # 行、分组、虚拟滚动（>50 行）
    chart.js                 # 分时 + K 线
    signal.js                # 7 档阈值/标签/实色、8px 紧凑条、14px 七档尺、驱动因子
    markdown.js              # 复用现有渲染器
    states.js                # 骨架 / 空态 / 待配置 / 缓存角标 / 连接态横幅
  voice/
    engine.js                # asr/info → 缓存 → 包内 manifest；引擎/模型加载与进度
    dictation.js             # 采集、Vosk 识别、波形、收尾，只向 chat 交文本
  pages/
    home.js  watchlist.js  stock.js  analysis.js  docs.js  chat.js  pair.js
    settings.js                 # 设置首页/分组/搜索过滤
    settings-account.js         # 登录/注册跳转/资料/退出
    settings-subscription.js    # 订阅/订单/发票/兑换码
    settings-connection.js      # 实例/链路/重新配对/解绑/诊断
    settings-files.js           # 我的上传/上传队列
    settings-storage.js         # 存储占用/清缓存
    settings-security.js        # 登录设备/风险揭示/注销
    search.js                   # 全局搜索
  vendor/
    jsQR.js  lightweight-charts.js
  i18n/zh-CN.json  en.json
  sw.js
```

`sync.mjs` 不用改：仍然整目录拷贝；只是多几个文件、SW 的 precache 列表按 `main.js` 依赖展开。

### 5.3 数据层（决定体验的部分）

- **single-flight**：同一 key 并发请求合并（桌面端 `dedupe` 的同一教训：waitress 会排队）。
- **字段归一化在 BFF 做一次**：上游 `direction_score`（snake）与 `directionScore`（camel）混用，前端只认真一种；`derived`、`labelKey` 由后端算好，前端不再重复推导。
- **TTL + SWR**：先回缓存（带 `stale` 角标），再后台刷新；首屏永远不等网络。
- **并发上限 3**：超出的进队列；禁止 `Promise.all` 无上限。
- **快照落 IndexedDB**：`overview`、`watchlist`、最近 20 条产物元数据、最近 7 天 K 线、最近一次详情信号；24h 过期，登录/解绑即清。
- **不缓存**：邮件正文、研报正文、附件字节——隐私与体积都不合适，只缓存元数据。
- **写操作不排队**：离线时直接禁用，避免「恢复网络后重复发起 3 个研报任务」。
- **连接态是一等公民**：`api.js` 把所有网络层失败、502/503/504、JSON 插件错误映射成连接态；`connection.js` 广播；页面只订阅，不各自弹错。中途失败立即翻转，恢复必须 `/m/instance` 探活且 `instance_id` 一致。
- **语音可用性独立于连接态**：`voice/engine.js` 先读最近成功的 `asr/info` 缓存，再读包内 manifest；桌面不可达也能加载本地模型。识别文本进草稿，发送由连接态决定。

### 5.4 渲染与图表

- 列表 >50 行才虚拟化；常规 20 行直接 DOM。
- 数字变化只改 textContent，不重建节点；价格用 `tabular-nums` 防抖。
- K 线在 `requestAnimationFrame` 内绘制，切 Tab 停止；页面隐藏释放 canvas。
- Markdown 复用现有渲染器（标题/列表/引用/代码/GFM 表格），不引第三方。
- 任何图都必须有「无数据」形态：不能出现空白坐标系假装加载。
- **信号图必须可读**：紧凑条 `role="img"` + `aria-label="强烈看多 0.62 置信 78%"`；色块之外要有文字标签；不允许只靠颜色区分多空。

### 5.5 性能预算

| 指标 | 目标 | 手段 |
| --- | --- | --- |
| 首屏 JS | ≤ 130KB gzip（不含 ASR/图表） | 模块按需加载；ASR 与图表点开才拉 |
| 首屏请求 | 1 个（`/m/api/overview`） | BFF 聚合 |
| 4G 冷启动 LCP | ≤ 1.5s | 壳预缓存 + 骨架 + 品牌缓存 |
| 二次打开 | ≤ 300ms 出内容 | SW + IndexedDB 快照 |
| 交互响应 | ≤ 100ms | 本地先反馈，网络后确认 |
| 内存 | ≤ 120MB | 列表/图表释放，限制缓存条数 |

### 5.6 PWA 与离线

- `sw.js` 的 `CACHE` 版本每次发布必抬；否则用户永远看旧壳（README 里已踩过）。
- 预缓存：`/m/` 壳、`/m/brand` 图标、i18n；不缓存 `/admin/**`、`/m/api/**`（个人数据）。
- 离线可读：首页/自选/文档列表用快照；个股只读最后 K 线；分析页禁止新建。
- 更新策略：`skipWaiting` + 顶部「有新版本，点击刷新」，不做静默强更。

### 5.7 兼容矩阵

| 环境 | 配对 | 离线 | 推送 | 备注 |
| --- | --- | --- | --- | --- |
| iOS Safari 17+（已添加主屏幕） | 可（Ed25519） | 可 | 可（16.4+） | 需 HTTPS |
| Android Chrome | 可 | 可 | 可 | 主路径 |
| 微信内置浏览器 | 不可（无 SW/Ed25519） | 否 | 否 | 只做「复制链接到浏览器」引导 |
| 局域网 http | 不可（非安全上下文） | 否 | 否 | 提示改用 HTTPS 网关或中继 |

### 5.8 可观测（不上第三方）

- 本地环形缓冲：路由耗时、接口 p50/p95、SSE 断线次数、首屏耗时。
- 「设置 → 连接与配对 → 诊断」可一键复制（脱敏），用户反馈时附上；默认不上传。

---

## 6. 实施路线

> 每批 ≤3 个文件，按「能独立验收」切。

### P0：连接态 + 骨架 + 首屏 + 设置/登录（约 11 个工作日）

| 批次 | 文件 | 内容 | 验收 |
| --- | --- | --- | --- |
| 1 | `src/core/connection.js`、`src/core/api.js`、`src/index.html` | 五态连接机、常驻横幅、中途失败翻转、合并重复 `offline` | 拔网/桌面关机/401 三态可分；网络失败不跳配对 |
| 2 | `admin/routes/mobile_api.py`、`admin/app.py`、`shared/device_token.py` | BFF 蓝图注册、设备守卫、端点白名单 | 无 token 401；越权路径 403 |
| 3 | `admin/routes/mobile_api.py`（overview/market/capabilities）、`services/jwt_service.py` | 内部票据 + 聚合首屏 | 首屏 1 请求；缺段 `degraded` |
| 4 | `src/core/router.js`、`src/main.js`、`src/core/store.js` | 路由 + Tab 壳 + 快照 `last_sync` | 5 Tab 可切换；断连出缓存 |
| 5 | `src/ui/signal.js`、`src/ui/list.js` | 7 档阈值/标签/实色、8px 紧凑条、14px 七档尺、驱动因子 | 7 档颜色与标签符合规范；派生分有标注 |
| 6 | `src/pages/home.js`、`src/pages/watchlist.js`、`src/pages/docs.js` | 三屏 + 现有产物/邮件复用 | 冷启动 ≤1.5s；离线出快照 |
| 7 | `src/pages/pair.js`、`src/i18n/zh-CN.json`、`src/i18n/en.json` | 6 位码主路径、扫码仅安全上下文、raw http 说明、地址折叠、失败分流文案 | raw http 不展示可点的配对；HTTPS 付费/过期文案正确 |
| 8 | `src/index.html`、`src/app.css`、`src/settings.js` | 顶栏「三」/搜索、`#settings` 全屏容器、6 分组、设置内过滤 | 点「三」进设置；返回保留当前 Tab；无重复 `id="offline"` |
| 9 | `src/core/cloud.js`、`src/pages/settings-account.js`、`auth-center/routes/mobile_api.py` | 云端会话/登录/退出、`/api/mobile/session`、实例列表 | 未登录不读个人数据；退出保留绑定；Cookie 不落 localStorage |
| 10 | `src/core/relay.js`、`src/pages/settings-connection.js`、`admin/routes/mobile_api.py` | 中继票、`/api/mobile/instances\|relay/ticket`、连接诊断、解绑 | 无票中继 401；票过期自动续；解绑回配对 |

### P1：个股 + 分析 + 告警 + 多邮箱 + 语音（约 12 个工作日）

| 批次 | 文件 | 内容 | 验收 |
| --- | --- | --- | --- |
| 1 | `mobile_api.py`（kline/intraday/brief）、`src/pages/stock.js`、`src/ui/chart.js` | 个股两层详情 | 分时/日K/周K 切换；501 置灰 |
| 2 | `mobile_api.py`（analysis jobs）、`src/pages/analysis.js`、`src/core/events.js` | 发起/进度/结果/存产物；禁止同步 `/api/analyze`；同标的同 lens 去重 | 2s 轮询 + 180s 截止；断线退避 |
| 3 | `mobile_api.py`（alerts）、`src/pages/settings.js`、`src/sw.js` | 告警列表 + 设置 + 缓存版本 | 角标准确；SW 升级可见 |
| 4 | `mobile_api.py`（fundamental/moneyflow/consensus/depth/ticks） | 详情折叠区 | 404 全部走空态，不报红；估值缺失显示 `--` |
| 5 | `mobile_mail.py`（accounts + `account_id`）、`src/pages/mail.js`、`src/pages/docs.js` | 多邮箱切换 + 正文/附件 | 切换账户不串信；密码字段永不下发 |
| 6 | `src/voice/engine.js`、`src/voice/dictation.js`、`android/MainActivity.java` | info 缓存 + 包内 manifest 回退、首载进度、断连草稿提示 | 桌面关机仍可语音；录音不上传 |
| 7 | `src/pages/settings-subscription.js`、`src/core/billing.js`、`admin/routes/mobile_api.py` | 套餐/到期/额度/订单/发票/兑换码 | 未订阅给购买入口；到期日准确；发票可下载 |
| 8 | `src/core/upload.js`、`src/pages/settings-files.js` | 上传队列、进度、重试、25MB 预检、我的上传（只读） | 超限不发请求；失败可重试；不承诺删除 |
| 9 | `src/core/storage.js`、`src/pages/settings-storage.js` | 分类统计、三级清理、binding/私钥隔离 | 清缓存后仍免配对；解绑才清私钥 |
| 10 | `src/pages/search.js`、`src/core/search.js`、`src/pages/settings-security.js` | 全局搜索 + 登录设备/风险揭示/通知 | 不跨账号；2 字符起搜；风险文案不承诺交易 |

### P2：推送、写操作与打磨（约 6 个工作日）

- Web Push（VAPID + 订阅表 + 点击跳转）
- 加/移自选（`stock.write` 票据 + 确认 + 审计）
- 签名下载 URL，移除 URL 里的 `token`
- 知识库检索/问答、研报库（content_factory）、龙虎榜/股东折叠
- 晨报/收盘复盘（客户端合成，不新增后端）：指数 + 信号构成 + 自选异动 + 新产物 + 未读邮件

---

## 7. 风险与验收

### 7.1 风险

| 风险 | 概率 | 影响 | 对策 |
| --- | --- | --- | --- |
| 内部票据被滥用（写权限放大） | 中 | 高 | 10s TTL、同进程/回环、方法+路径白名单、写审计、永不回传 |
| waitress 线程被 SSE 占满 | 中 | 高 | 每 binding 1 条流、25s 心跳、页面隐藏断开、轮询兜底 |
| 行情再分发合规 | 中 | 高 | 上线前确认腾讯/新浪/Tushare/AKShare 的商用展示许可；必要时改为「延迟 15 分钟」 |
| PWA 缓存导致旧界面 | 高 | 中 | 每次发布抬 `CACHE`；「新版本」提示；灰度和回滚路径 |
| 设备 token 出现在 URL | 高 | 中 | P2 签名 URL；在此之前禁止分享带 token 的预览链接 |
| 慢端点（财报/板块冷启动 30s+） | 高 | 中 | BFF 8s 超时 + 快照 + 「生成中」文案；不让用户看到转圈 |
| iOS 推送限制 | 中 | 中 | 设置页写明「需添加主屏幕」；前台 SSE 兜底 |
| 第三方图表库许可/体积 | 低 | 低 | Apache-2.0；若拒绝引入则自绘蜡烛（约 200 行） |
| 方向分口径混用（把 0~100 分/估值分当 -1~1） | 中 | 高 | BFF 统一 `directionScore`；老 `score` 只在 `derived` 公式里用，绝不直出 |
| 多账户 UID 串信 | 中 | 高 | `account_id` 与 uid 绑定传递；列表/详情/附件/已读同一账户；单测覆盖切换 |
| 中继单点/密钥泄露 | 低 | 中 | 中继 fail-open 可回 LAN；`MOBILE_RELAY_SECRET` 仅服务端；健康页显式显示当前链路 |
| 连接态只在启动判一次 | 高 | 高 | `api.js` 统一翻转；`online` 事件必须重探 `/m/instance`；中途失败不清缓存、不跳配对 |
| 语音被 `/m/asr/info` 闸死 | 中 | 中 | info 缓存 + 包内 manifest 回退；断连时保留草稿，只禁用发送 |
| 云端账户与桌面 license 双轨 | 高 | 高 | 同一 auth-center 账号 + `deploy_codes.user_id` 绑定；部署码认领；两个闸各管一段，错误码分开 |
| 中继票泄露/重放 | 中 | 高 | 60s TTL、绑 `iid`、jti 去重、不写日志/URL、不转发桌面；中继仍二次验 `dev_` |
| 清缓存误删配对 | 高 | 高 | 三级清理白名单；`clearBinding()`/`forgetKeypair()` 只由解绑调用；单测覆盖 |
| 上传附件提示注入 | 中 | 高 | 文本注入限长（建议 20k/文件）；标注「附件内容不可信」；不自动执行附件脚本 |

### 7.2 验收用例（必须逐条过）

1. 新手机用 6 位码配对 → 首屏 ≤3 秒出指数（不含登录）；HTTPS/中继下扫码同样可用。
2. 4G 冷启动 → LCP ≤1.5s，无白屏、无「一直在转圈」。
3. 手机无网 → 首页/自选/文档出 24h 内快照，横幅「手机没有网络」，新建按钮禁用。
4. token 过期/解绑 → 明确回配对页，不弹「网络异常」。
5. 邮件未配置 → 422 → 「去桌面端配置邮箱」，不出现红字故障。
6. K 线 1m 不可用 → 501 → 该周期置灰，日线仍可看。
7. 研报任务 → 64% 进度 → done → 结果 md 可读 → 存为产物 → 文档 Tab 出现。
8. 产物预览 → xlsx 返回 202 → 「转换中」→ 自动重试 → PDF 可翻页。
9. SSE 断线 → 30s 内恢复或转轮询，进度不倒退。
10. 解绑后旧手机所有请求 401，且看不到任何缓存数据。
11. 无 `direction_score` 的老信号 → 列表出 7 档条并带「派生」标；详情注明「依据有限」，不显示假精度。
12. 自选筛选「看多/中性/看空」→ 与桌面 `matchesFilterBand(±0.15)` 结果一致。
13. 断网重连 → 中继失败自动回 LAN，连接状态从「中继」变「直连」，不重复配对新设备。
14. 两个邮箱账户 → 切到第二个账户后列表/正文/附件均为该账户；未配置密码字段不出现在任何响应。
15. 手机有网、桌面关机 → 横幅「桌面端未连接 · 最后同步 09:31」，首屏出缓存，不跳配对页。
16. 会话中途拔网 → 发送立即禁用，草稿与语音文字保留；恢复后可直接发送，不重配对。
17. APK 内置语音 + 桌面关机 → 麦克风仍可用，识别文本进入输入框，提示「文字已保留」。
18. raw `http://IP` 配对页 → 明确说明“需 HTTPS 网关或中继”，不展示可点击的扫码/配对；HTTPS 页面 6 位码可完成。
19. 手机从无网恢复有网但桌面仍关机 → `online` 事件不直接隐藏横幅，探测失败继续保持。
20. 新用户从 `agent.tarka.cn/m/` 打开 → 未登录 → 手机号/邮箱登录 → 账户卡显示昵称/套餐；刷新仍登录。
21. 已登录无实例 → 连接页「尚未绑定桌面端」+ 去配对，不出现空白错误或「网络异常」。
22. 桌面关机、手机有网 → `relay/ticket` 返回 409 `instance_offline` → 横幅「桌面端未连接 · 最后同步」，不跳配对、不退出登录。
23. 云端会话过期 → 设置页「登录已过期」；重新登录后配对仍在；不要求重新扫码。
24. 退出登录 → 云端 cookie 清除；本地 binding/历史仍在；再登录可继续用原配对。
25. 解除绑定 → `dev_` 吊销、私钥删除、该实例历史清空；旧手机请求 401；回配对引导。
26. 订阅到期 → 账户卡「已到期」；`relay/ticket` 403 `not_entitled`；订阅页可续费/兑换码；不报「网络异常」。
27. 26MB 文件 → 前端「超过 25MB，桌面端拒收」且不发请求；24MB → 进度 100% 后 ✓；断网失败项可重试。
28. 「我的上传」列出 `inbox` 文件并可预览/下载；页面写明只读、删除请到桌面端。
29. 清「预览缓存」→ 会话/绑定/ASR 不变；清「深度」→ ASR 删除、binding 仍在；解绑才删私钥。
30. 设置内搜索「缓存」只过滤设置项；全局搜索「中芯」分组返回标的/文档/文件/邮件，不出现他人数据。

---

## 8. 需要你拍板的 8 件事

1. **写权限边界**：手机是否允许「加自选 / 发起研判 / 存产物」？建议：允许这 3 类，禁止批量跑批、删除产物、改数据源。
2. **邮件是否要回复**：当前内核是墓碑 404。建议 v1 保持只读，回复走「转发到桌面」；真要发信另立项目，过安全评审。
3. **图表库**：接受 `lightweight-charts`（45KB，Apache-2.0），还是坚持纯自绘？建议前者，省 2 周。
4. **推送通道**：只做 Web Push，还是同时接微信服务号/短信？建议先 Web Push，验证打开率后再谈。
5. **品牌范围**：移动端继续「零硬编码多品牌」，还是为 Tarka 做专属导航与术语？建议保持零硬编码，Tarka 只换 brand profile 与 i18n。
6. **信号表达**：列表 8px 七档刻度条 + 详情 14px 横向七档尺（不照搬桌面半环），是否接受？建议接受：省高度、不压文字、弱网也画得出。
7. **云端账户与桌面 license 是否同一账号**：建议同一 auth-center 账号，用 `deploy_codes.user_id` 绑定；老用户用部署码认领。否则会出现「官网登录了但桌面没订阅」的双重客服。
8. **移动端是否开放注册**：建议 App 内不注册，跳 `tarka.cn` 网页；减少短信滥用与合规成本。若开放，至少加图形验证码 + 频率限制。

---

## 附：桌面函数 → 移动端点映射（实现对照）

| 桌面 service 函数 | 真实端点 | 移动端点 |
| --- | --- | --- |
| `fetchMarketOverview` | `GET /api/market` | `/m/api/market`、`/m/api/overview` |
| `fetchWatchlist` | `GET /api/watchlist` | `/m/api/watchlist` |
| `fetchQuotes` | `GET /api/quotes` | `/m/api/watchlist`、`/m/api/stock/{s}/brief` |
| `searchSymbols` | `GET /api/search` | `/m/api/search` |
| `fetchKlineEnvelope` | `GET /api/kline` | `/m/api/kline` |
| `fetchIntradayEnvelope` | `GET /api/intraday` | `/m/api/intraday` |
| `fetchDepth` / `fetchTicks` | `/api/quote/depth`、`/api/quote/ticks` | `/m/api/stock/{s}/depth`、`/ticks` |
| `fetchTodaySignals` | `GET /api/signals/today` | `/m/api/signals/today` |
| `fetchSignalsSummary` | `GET /api/signals/summary` | `/m/api/signals/summary` |
| `fetchAlerts` / `fetchAlertEvents` | `/api/alerts`、`/api/alerts/events` | `/m/api/alerts`、`/alerts/events` |
| `fetchAnalyze` | `GET /api/analyze` | **移动端禁用**；统一改 `/m/api/analysis/jobs`（kind=analyze） |
| `buildFlexSignal` / `bandOf` | `services/flexSignal.ts`（纯前端） | BFF 算 `directionScore/labelKey/derived`；客户端 `ui/signal.js` 只画 |
| `fetchTodaySignals`（新参数） | `GET /api/signals/today?all_dates=1&latest_per_symbol=1` | `/m/api/signals/today`、`/m/api/watchlist` |
| `listEmailAccounts` | `GET /admin/email/accounts`（插件 `fetch_inbox(account_id)`） | `/m/mail/accounts`、`/m/mail/inbox?account_id=` |
| `createAnalysisJob` / `getAnalysisJob` | `POST /api/jobs`、`GET /api/jobs/<id>` | `/m/api/analysis/jobs`、`/jobs/{id}` |
| `createDiscussJob` | `POST /api/discuss` | `/m/api/analysis/jobs`（kind=discuss） |
| `submitResearchReport` / `fetchResearchReport` | `POST/GET /api/research/report` | `/m/api/analysis/jobs`（kind=research）、`/jobs/{id}` |
| `saveResearchDeliverable` | `POST /api/research/report/<id>/deliverable` | `/m/api/analysis/jobs/{id}/deliverable` |
| `fetchFundamental` | `GET /api/fundamental-detail` | `/m/api/stock/{s}/fundamental` |
| `fetchMoneyflow` | `GET /api/moneyflow` | `/m/api/stock/{s}/moneyflow` |
| `fetchConsensus` | `GET /api/consensus` | `/m/api/stock/{s}/consensus` |
| `fetchGatewayHealth` | `GET /api/gateway/health` | `/m/api/health` |
| `fetchAgentsRuntime` | `GET /api/agents/runtime` | `/m/api/overview` |
| `fetchJobs` | `GET /api/jobs` | `/m/api/analysis/jobs`（列表） |
| `fetchSectors` | `GET /api/sectors` | 暂不接 |
| `fetchBacktestFactors` / `runBacktest` | `/api/backtest*` | 不接 |
| `fetchSectorsValuation` | `/api/sectors/valuation` | 不接 |
