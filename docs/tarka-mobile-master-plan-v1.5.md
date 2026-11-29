# Tarka 投研移动端方案 v1.5：总纲、明暗主题与 i18n 标准

**日期**：2026-11-27　**范围**：`verorun-mobile`（PWA / Android 壳）、`verorun-code`（内核与官网）、`verorun-workplace`（桌面壳与中继客户端）
**性质**：方案总纲（替代 v1.3 的散篇结构）＋ 明暗双主题设计规范 ＋ 双语（zh-CN / en-US）i18n 标准
**权威源**：本文为唯一总纲；v1.3 的三篇专题（重构、连接与语音、设置与账户）降为附录级依据，冲突以本文为准

---

## 0. 一页结论

1. **中继链路不是规划，已经落地并在生产运行**。服务端 `mobile_relay.py` 部署于 124.223.113.190（127.0.0.1:8090，nginx `agent.tarka.cn/relay/` 反代），桌面客户端 `relay_agent.py` 与壳层拉起逻辑在 `feat/flex-signal-*` 分支。方案的核心网络前提成立。
2. **真正缺的是三层**：`/m/api/*` BFF 聚合层、云端会话与中继票（三层凭据）、桌面端配对页。前端 5 Tab 骨架与连接态机属同批施工。
3. **本轮新增明暗双主题**：三档切换（跟随系统 / 浅色 / 深色）、双套设计令牌、图表与 PWA/Android 联动、首屏防闪烁。视觉稿已实现并可切换，规范见第 4 章。
4. **本轮新增 i18n 标准**：三套体系（桌面 6202 键 i18next、移动 101 键自研、内核 5009 行 YAML）必须收敛为「同术语表、同插值语法、同门禁」。移动端不是从零建——现有 101 键双语 100% 对称、译文为人工级质量，缺的是**键预算、术语冻结与 CI 门禁**，规范见第 5 章。
5. **执行顺序调整**：P0a 不依赖中继（5 Tab + 连接态机 + overview BFF）先行，P0b 中继与云账户并行；这样局域网/HTTPS 网关用户先拿到价值。

---

## 1. 实施现状（代码与部署核实）

### 1.1 能力清单

| 能力 | 真实位置 | 状态 |
| --- | --- | --- |
| 配对码 / claim / Ed25519 握手 | `admin/routes/mobile_bind.py` | 已实现 |
| 设备 token `dev_` 与 scope 白名单 | `shared/device_token.py` | 已实现 |
| 付费闸 `mobile_requires_paid` | `mobile_bind.py` `_mobile_entitled()` | 已实现 |
| 中继服务端（WebSocket 会合点） | `tools/mobile_relay.py`，服务器 `~/mobile-relay/` | 已实现，运行中 |
| 中继客户端（桌面出站） | `tools/relay_agent.py` | 已实现（分支） |
| 桌面壳拉起与闸门 | `local-core-manager.ts` `spawnRelayAgent()` | 已实现（分支） |
| 权益闸（W3 闸③） | `/m/entitlement` + `MOBILE_RELAY_ENTITLE_GATE` | 已实现，默认关闭 |
| 异步研判任务 | `plugins/stock_analysis/routes.py` `/api/jobs` | 已实现 |
| 最近信号跨日 | `all_dates=1` / `latest_per_symbol=1` | 已实现（分支） |
| 柔性信号契约 | `directionScore / divergence / drivers` | 已实现（分支） |
| `/m/api/*` BFF 聚合 | 无 | **缺失** |
| 云端会话 + 中继票 | auth-center 无 `/api/mobile/*` | **缺失** |
| 桌面端配对页 | 无路由、无出码 UI | **缺失** |
| 5 Tab 骨架 / 连接态机 | 前端仍是聊天 + 抽屉 | **缺失** |
| 明暗主题 | 视觉稿已实现，App 未接 | **本轮新增** |
| 语言包（zh-CN / en） | `src/i18n/*.json`，`GET /m/i18n/<locale>.json` 下发 | 已实现，101 键双语 100% 对称 |
| i18n 门禁 / 术语表 / CJK 基线 | 无 | **缺失**（第 5 章） |

### 1.2 分支事实

| 仓库 | 分支 | 提交 | 内容 |
| --- | --- | --- | --- |
| verorun-code | `origin/feat/flex-signal-contract-20261125` | `ee999cf5` | 中继收编 `tools/`（服务端 + 客户端 + README + env 样例 + 自测） |
| verorun-code | 同上 | `8421784d` 等 | Ed25519 验签订正、`all_dates`、柔性信号契约、`/m/entitlement` |
| verorun-workplace | `origin/feat/flex-signal-ui-20261125` | `55ea60e` | 壳层 `spawnRelayAgent()`，fail-open，独立生命周期 |

**对齐要求**：移动端工作必须基于上述两个分支或先合入主干；当前 `feat/ui-v3` 不含 `55ea60e`，直接在其上开发会丢拉起逻辑。

### 1.3 文档漂移更正

v1.3 的《设置与账户》把 `mobile_relay.py`、`relay_agent.py`、`relay.README.md` 当作既有代码引用，当时在三个仓库的默认分支上确实不存在——它们在同日 16:59 与 17:37 进入两个远程分支，并已于 11-23 部署。结论：**中继已实现，三层凭据（登录态 → 中继票 → 设备 token）仍未实现**，`relay.README.md` 的“尚未实施”清单准确。

---

## 2. 架构

```
手机(4G) ──https/wss──▶ agent.tarka.cn (nginx)
                           ├─ /m/*        → 站点/壳
                           └─ /relay/i/<iid>/* → mobile_relay :8090
                                                   ▲ 出站 WSS 长连
                                        relay_agent.py（用户电脑）
                                                   │ 127.0.0.1:adminPort
                                                   ▼
                                            桌面内核 :8084
```

**三道闸，各管一段**

| 闸 | 判定方 | 失败表现 | 现状 |
| --- | --- | --- | --- |
| ① 付费闸 | 内核 `_mobile_entitled()` | 403 `mobile_requires_paid` + 购买链接 | 已开 |
| ② 设备闸 | 内核 `device_token` | 401，不触碰绑定 | 已开 |
| ③ 权益闸 | 中继反查 `/m/entitlement` | 注册即踢除（fail-closed） | 默认关，待发版 |

**凭据分层**

- 云端会话：`.tarka.cn` HttpOnly Cookie，7 天，只发官网域；绝不进桌面。
- 中继票：60 秒 JWT，绑 `user + instance`，只发 `/relay/i/<iid>/*`；不落盘、不透传桌面。**待建**。
- 设备 token：`dev_`，30 天，只发内核。已建。

**失败语义五态（互斥）**：已连接 / 桌面不可达 / 插件降级 / 绑定失效 / 手机无网。恢复后自动回到“已连接”，不弹窗、不跳配对页；只有 401 与 instance_mismatch 才进配对。

---

## 3. 信息架构与关键体验

5 Tab：首页、自选、对话、分析、文档；设置中心五域：账户与订阅、连接与配对、文件与存储、安全与风险、通知与偏好。

四条体验原则（相对 v1.3 的增量）：

1. **门槛收敛**。登录 → 实例选择 → 配对共用一条引导线；已有设备绑定时自动连接（记忆基址优先），跳过全部中间步骤。三道门槛各自成页是首因流失。
2. **断连可自助**。琥珀横幅本体可点，展开连接诊断卡（当前路由、直连/中继延迟、最后同步、重试）；不把诊断埋进设置。
3. **完成时刻内联展开**。任务到 100% 原地展开结论与三条理由，附“查看全文”；系统通知只做兜底。
4. **列表减负**。自选行只画 8px 七档条 + 置信度，档位文字进详情；低置信空心、派生加 `≈`，不伪造精度。

---

## 4. 设计系统与明暗主题

### 4.1 切换策略

| 项 | 规则 |
| --- | --- |
| 档位 | 跟随系统（默认）/ 浅色 / 深色，三档互斥 |
| 存储 | `localStorage['tarka.theme']`，值为 `system\|\|light\|\|dark` |
| 首屏 | `<head>` 内联脚本在首次绘制前写 `data-theme`，杜绝闪白/闪黑 |
| 监听 | `prefers-color-scheme` 变化仅在 `system` 档生效 |
| 入口 | 顶栏图标一键切换 + 设置·通知与偏好·主题三档选择器，两处同源 |
| PWA | `manifest.theme_color` 双值，`meta[name=theme-color]` 随切换更新 |
| Android | WebView 背景色与状态栏颜色跟随；暗色下不强制 `light` 状态栏图标 |

### 4.2 核心令牌

| 令牌 | 深色 | 浅色 | 用途 |
| --- | --- | --- | --- |
| `--bg` | `#060D1A` | `#F6F9FD` | 页面底 |
| `--card-top/bottom` | `rgba(19,39,68,.55)` / `rgba(11,23,40,.6)` | `rgba(255,255,255,.94)` / `#FFFFFF` | 卡片渐变 |
| `--panel/--panel-strong` | `rgba(15,31,53,.65/.85)` | `#EDF3FA` / `#FFFFFF` | 输入、气泡 |
| `--text` | `#E9F0FA` | `#0E1D2C` | 主文字 |
| `--text-2` | `#D7E4F2` | `#33475C` | 次文字 |
| `--muted/--faint` | `#8BA0BC` / `#5F7593` | `#5B6F86` / `#8497AC` | 辅助、占位 |
| `--line/--line-strong` | `rgba(255,255,255,.075/.14)` | `rgba(15,30,46,.09/.18)` | 分隔、描边 |
| `--fill-1/2/3` | `rgba(255,255,255,.03/.045/.07)` | `rgba(15,30,46,.035/.05/.075)` | 轻填充 |
| `--accent/--accent2` | `#0086C9` / `#33C3F0` | `#0072A8` / `#0891B2` | 品牌主色 |
| `--up/--down` | `#F5484F` / `#1FBF83` | `#D92D20` / `#0E8F62` | 涨 / 跌（中国口径） |
| `--up-text/--down` 文本 | `#FF9AA0` / `#66DDAE` | `#B42318` / `#0E8F62` | 小字号语义字 |
| `--warn/--warn-text` | `#E8B34A` / `#FFD79A` | `#A16207` / `#8A5A00` | 断连、降级 |
| `--nav-bg` | `rgba(6,13,26,.92)` | `rgba(255,255,255,.94)` | 底栏、设置栏 |
| `--sheet-bg` | `#0A1626` | `#FFFFFF` | 底部抽屉 |
| `--toast-bg/--toast-text` | `rgba(20,38,60,.97)` / `#DCE9F6` | `#FFFFFF` / `#0E1D2C` | 轻提示 |

### 4.3 七档色带（双套实色）

| 档位 | 区间 | 深色 | 浅色 |
| --- | --- | --- | --- |
| 强烈看空 | ≤ -0.67 | `#1FBF83` | `#0E8F62` |
| 温和看空 | -0.67 ~ -0.33 | `#1E9E70` | `#1C9A6E` |
| 偏空震荡 | -0.33 ~ -0.10 | `#4E9E7F` | `#5EA98C` |
| 中性观望 | -0.10 ~ +0.10 | `#94A6BC` | `#8C9AAB` |
| 偏多震荡 | +0.10 ~ +0.33 | `#B86A70` | `#C2717A` |
| 温和看多 | +0.33 ~ +0.67 | `#D14A50` | `#C9403F` |
| 强烈看多 | ≥ +0.67 | `#F5484F` | `#D92D20` |

规则：实色向中性灰过渡，禁止红绿插值；`confidence < 0.35` 空心 + “低置信”；`derived=true` 标 `≈` 并在详情注明“由枚举派生”；无数据用 `--`，不补 0。

### 4.4 图表与主题联动

canvas 不写死色值，统一从 `getComputedStyle(document.documentElement)` 读取 `--up/--down/--line/--muted/--pin-line`；主题切换后若详情页打开则立即重绘，不重建页面。网格线用 `--line`，坐标标签用 `--muted`，昨收虚线用 `--pin-line`。

### 4.5 实现约束

1. 组件内禁止出现十六进制色值，只允许 `var(--token)`；新增语义先加令牌再使用。
2. 品牌扩展 `brand.json`：`theme.accent` 单值（深浅共用校验对比度），`theme.dark.*` 与 `theme.light.*` 覆写 surface/text；缺省回落内置令牌。
3. 对比度硬门槛：正文 ≥ 4.5:1，大字与图形 ≥ 3:1；浅色下 `--up` 不得直接沿用 `#F5484F`（对比不足）。
4. 切换不得丢状态：滚动位置、当前 Tab、详情页、运行任务进度、输入框草稿全部保留。
5. 浅色下阴影收敛：用 `rgba(16,36,60,.14~.18)`，禁止纯黑大阴影。
6. 打印/导出与截图场景固定浅色，避免深色底浪费墨粉。

### 4.6 验收

1. 系统切浅色 → 应用在 `system` 档 1 帧内跟随，无闪白。
2. 手动锁定深色 → 系统切浅色不跟随；重启后保持。
3. 浅色下首页/自选/详情/设置/预览五页无深色残留块，无浅灰字压白底。
4. 详情页切换主题 → K 线与分时重绘，坐标与网格颜色正确。
5. 断连横幅、插件降级、绑定失效三态在浅色下对比度达标。
6. 七档条与刻度尺在浅色下仍能区分“温和”与“强烈”，中性档不偏红绿。
7. 首屏冷启动（4G）≤ 1.5s，主题脚本阻塞 < 5ms。
8. 无障碍：图表有 `role=img` 与文本替代；切换按钮有 `aria-label` 且状态可读。

---

## 5. i18n 标准（zh-CN / en-US）

移动端不是「顺手加个英文」，而是要在一套**已冻结术语**上扩到 5 Tab。本章是移动端 i18n 的唯一裁决依据；桌面端 `check-i18n.mjs` 的纪律沿用，规则冲突时以本章为准。

### 5.1 三套体系的现状与冲突

| 维度 | 桌面（verorun-workplace） | 移动（verorun-mobile） | 内核（verorun-code） |
| --- | --- | --- | --- |
| 规模 | 6202 / 6211 叶子键，84 顶层，约 300KB | 101 键，18 分组，6KB | `zh-CN.yml` 5009 行 / `en.yml` 5078 行 |
| 机制 | i18next + react-i18next，打包内联 | 自研 `t(key, vars)`，运行期 `fetch /m/i18n/<locale>.json` | `_('中文原文')`，DB-first + YAML 兜底 |
| 键形态 | `ns.group.item` 语义键 | 扁平点号语义键（已对齐） | **中文原文即 key** |
| 插值 | `{{name}}` | `{name}` ← **不兼容** | `%s` / f-string |
| locale 标签 | `zh-CN` / `en-US` | `zh-CN` / `en` ← **不一致** | `zh-CN` / `en` |
| 复数 | `_one` / `_other` | 无 | 无 |
| 门禁 | 8 项 + CJK 基线（931/966，冻结 2026-09-21） | 无 | 无 |

结论：**键命名已天然对齐（点号语义键），真正要收敛的只有三项——插值语法、locale 标签、门禁**。语言包不跨仓复用：桌面 306KB 里绝大部分是 V3 页面专有命名空间，移动端只显示约 450 条，复用等于背 300KB 包袱并引入不可能出现的键。

### 5.2 locale 标识归一

| 位置 | 规范值 | 兼容读取 |
| --- | --- | --- |
| 文件名 | `zh-CN.json` / `en-US.json` | 旧 `en.json` 保留一个版本周期 |
| URL / API 参数 | `locale=zh-CN` / `locale=en-US` | `en*`、`en_US` → `en-US`；`zh*` → `zh-CN` |
| `<html lang>` | 同上，必须与当前语言一致 | — |
| 本地存储 | `verorun_lang`（与桌面同名） | 读到旧 `verorun.mobile.locale.v1` 时迁移后删除 |
| 云端 | `preferred_locale`（三层凭据落地后由账户下发） | 优先级：本地显式选择 > 云端 > 系统 |

优先级链固定为：**URL `?lang=`（仅调试）> 本地显式选择 > 云端偏好 > `navigator.languages` > `zh-CN`**。`navigator.languages` 需逐项归一化后再匹配，不能只取第一项（`zh-Hant-TW` 应落到 `zh-CN` 而非英文）。

### 5.3 键命名与预算

规则：

1. 三层点号 `区.对象.属性`，全小写驼峰段，如 `home.signal.confidence`。
2. 键名禁止含中文、禁止含数字序号（`card1/card2` 只在真列表模板允许，且必须走动态族登记）。
3. 一个文案多处复用必须抽公共键（`common.*`），禁止复制粘贴同一译文。
4. 枚举类文案（七档、连接五态、任务四态、插件状态）一律走**动态族** `t('signal.band.' + key)`，并在门禁登记表里登记前缀，否则会被判为未使用键而误删。

键预算（上限，超出需在评审里说明）：

| 区 | 预算 | 说明 |
| --- | --- | --- |
| `gate.*` `pair.*` | 30 | 现有 26，配对流程基本定稿 |
| `home.*` | 55 | 指数、研判主卡、任务条、自选前 3、未读、断连横幅、空态、下拉刷新 |
| `watch.*` | 45 | 分组、排序、筛选、搜索、七档、置信、派生、空态 |
| `stock.*` | 50 | 价格区、四宫格、图表、七档尺、驱动因子、AI 研判、操作栏、免责 |
| `chat.*` | 75 | 现有约 42 + 上下文引用、技能、模型切换、历史会话 |
| `docs.*` | 45 | 产物 / 知识库 / 邮件三段 + 预览 + 下载 |
| `settings.*` | 60 | 账户、连接、通知、主题、语言、订阅、设备、关于 |
| `conn.*` `job.*` `signal.*` `err.*` `unit.*` `common.*` | 90 | 枚举族与公共词 |
| **合计** | **450 ± 50** | 英文侧同键同量 |

### 5.4 插值与复数

**统一为 `{{name}}`**（对齐 i18next 与桌面 `TOKEN_RE`），移动端 `t()` 改写解析器，迁移期同时兼容旧 `{name}`：

```js
// 先用双花括号（新规范），再兜底单花括号（迁移期，v1.6 移除）
const INTERP = /\{\{\s*([\w.]+)\s*\}\}/g;
```

硬约束：

1. **禁止字符串拼接组句**。`'共 ' + n + ' 条'` 在英文里语序不同，必须整句式键加占位符。
2. 复数走 `Intl.PluralRules(locale).select(n)`，键形如 `watch.count_one` / `watch.count_other`；中文只写基键，不写 `_one`。
3. 占位符名两语言必须完全一致（门禁校验），否则英文漏参时界面显示 `{{count}}`。
4. 占位符值不参与翻译，不得在译文里改写占位符名称。

### 5.5 术语表（冻结，新增需评审）

| 中文 | English | 禁用译法 |
| --- | --- | --- |
| 研判（AI 研判） | research call | analysis / report / research report |
| 方向分 | `directionScore` | direction score / directional score |
| 分歧度 | divergence | dispersion / disagreement |
| 驱动因子 | drivers | factors / contributors |
| 七档（信号刻度） | seven-band scale | seven levels / seven grades |
| 中继 | relay | transit / transfer / proxy |
| 配对 / 解绑 | pairing / unpair | bind / link / connect / unbind |
| 实例 | instance | node / server |
| 设备令牌 | device token | device key / device credential |
| 权益（订阅权益） | entitlement | rights / privilege |
| 产物 | artifact | product / output / deliverable |
| 自选（自选股） | watchlist | favorites / self-selected |
| 低置信 | low confidence | low certainty |
| 派生（枚举派生） | derived | inferred / estimated |
| 断连 | disconnected | offline（`offline` 专指设备无网络） |
| 快照 | snapshot | cache / copy |
| 异步任务 | background job | async task / task queue |
| 收件箱 | inbox | mail box / mailbox list |

> 「断连」与 `offline` 必须分开：五态连接机里 `disconnected` 是"连不上桌面"，`offline` 是"手机没网"，两者的文案与补救动作完全不同。

### 5.6 数字、单位、时间

| 场景 | 中文 | 英文 | 规则 |
| --- | --- | --- | --- |
| 金额 | `¥12.34` | `CNY 12.34` | 货币符号不翻译但位置变；千分位走 `Intl.NumberFormat` |
| 大数 | `3.2 亿` / `4500 万` | `320M` / `45M` | 英文强制 M/B，禁止出现 `yi` / `wan` |
| 涨跌 | `+1.23%` / `-0.45%` | 同左 | 符号在前、无空格；`0.00%` 不带符号 |
| 日期 | `11月27日` | `27 Nov` | `Intl.DateTimeFormat`，不用字符串拼接 |
| 相对时间 | `3 分钟前` | `3 min ago` | `Intl.RelativeTimeFormat` |
| 时区 | `北京时间` | `GMT+8` | 固定 `Asia/Shanghai`；英文不用 `CST`（与美国中部时间歧义） |

所有数字位一律 `font-variant-numeric: tabular-nums`，否则切换语言后列宽跳动。

### 5.7 不译清单

品牌名、产品名（由 `GET /m/brand` 下发，含 `name` 与拉丁名）、股票代码、文件原名、用户输入回显、代码块与日志原文、插件 ID。

**股票简称优先用官方英文名**：Kweichow Moutai / SMIC / CATL / East Money / WuXi AppTec / Wuliangye / BYD / Ping An。只有无公认英文名时才保留中文——全界面保留中文名会让英文版看起来"没翻完"，而自造译名（如把中芯国际译成 "China Chip"）更不可接受。视觉稿已验证这 8 个名字的映射。

**服务端错误不得直出**：内核 `_('中文原文')` 返回的是中文，直接显示会造成中英混排。移动端一律按错误码映射——`err.http.<code>` / `err.biz.<slug>`，沿用桌面 `serverMessages.ts` 的映射思路；无映射时回落到 `err.generic` 并附「错误码」小字，绝不显示原始中文。

### 5.8 加载、缓存与切换

| 项 | 规则 |
| --- | --- |
| 首屏关键键 | 约 40 键（`gate/pair/conn/nav/err`）内联进 `index.html` 的 `<script type="application/json" id="i18n-bootstrap">`，首帧即可渲染 |
| 其余语言包 | 异步 `fetch` 后合并；未到时用 bootstrap 键兜底，禁止闪裸 key |
| Service Worker | 语言包用 stale-while-revalidate，**禁止 cache-first**（否则升级后文案永不更新）；按 `?v=<hash>` 或 ETag 失效 |
| 切换语言 | 不重载页面：重扫 `data-i18n` / `data-i18n-placeholder` / `data-i18n-title` / `data-i18n-aria-label` 四类属性 + 重渲染 JS 生成的列表区 |
| 切换后状态 | 保留当前 Tab、滚动位置、详情页、草稿、任务进度 |
| 文档语言 | `document.documentElement.lang` 同步；`dir` 预留 `ltr` |
| RTL 预留 | 布局用逻辑属性（`margin-inline-start` 替代 `margin-left`），避免将来阿拉伯语重写 |

### 5.9 门禁（CI 硬规则）

新增 `verorun-mobile/scripts/check-i18n.mjs`，对齐桌面 8 项裁剪为 6 项：

| # | 检查 | 失败处理 |
| --- | --- | --- |
| 1 | `t('字面量')` 与 `data-i18n*` 的键双语齐备（`_meta` 白名单） | exit 1 |
| 2 | 插值占位符 zh/en 逐键对称 | exit 1 |
| 3 | 键集完全对称（zh 有 en 无、反之间均报） | exit 1 |
| 4 | 动态族前缀必须在登记表内（`signal.band.`、`conn.state.`、`job.state.`、`docs.type.`…） | exit 1 |
| 5 | 硬编码 CJK 基线冻结（新建 `scripts/cjk-baseline.json`，首版 = 当前存量，只减不增） | exit 1 |
| 6 | 术语黑名单：指定键出现 `analysis/report/bind/link/offline` 等禁用译法 | exit 1 |

npm 脚本：`check:i18n`、`check:i18n:freeze`（重建基线，须在 MR 留痕）。移动端流水线并入现有门禁序列，成为与桌面同口径的一道闸。

### 5.10 英文排版约束

英文平均比中文长 30–50%，390px 下必须专项验证：

1. 按钮文案 ≤ 14 字符；超了允许两行，禁止缩字号（最低 11px）。
2. 卡片标题 `min-width:0` + `overflow-wrap:anywhere`，长单词不得撑破。
3. `pair.hint` 这类长说明文案（en 已 180 字符）行高 1.45，允许换行，不与图标同行挤压。
4. 底栏 5 个 Tab 英文标签 ≤ 8 字符（Home / Watch / Chat / Docs / Me）。
5. 表格类（七档列表右侧列）英文档位名放不下时**只显示条 + 数字**，档位名进详情页——与第 3 章的减负结论一致。视觉稿已按此实现：`html[lang="en-US"] .scol{width:56px}` 且 `.lab b{display:none}`，右列只留 8px 条 + 置信度。
6. **分句拼接要补空格**：中文常把一句话拆成多个内联节点（为了高亮关键词），英文拼接时中文不需要的空格必须有。字典用 `\s` 显式标记（`结论：` → `Bottom line:\s`、`88 分位` → `\s88th percentile`），否则渲染出 `Bottom line:Worth watching`、`at the88th`。这条只能靠逐页真机走查发现，静态检查抓不到。
7. 研判标题这类"大字号标题 + 小字统计"的组合，英文下统计串应 `display:block` 独立成行，否则 `51` 会孤零零留在标题末尾。

### 5.11 验收

1. 首次冷启动（4G、无缓存）不出现裸 key，不出现中英混排。
2. 英文下首页/自选/详情/聊天/文档/设置六页无溢出、无截断、无按钮文字换行错位。
3. 切语言后当前 Tab、滚动位置、详情页、草稿、任务进度全部保留。
4. 系统语言为 `en-US` 首次打开默认英文；显式选中文后重启保持。
5. `zh-Hant-TW` / `en-GB` / `ja-JP` 三种系统语言分别落到 `zh-CN` / `en-US` / `zh-CN`。
6. 断网后冷启动，语言包来自 SW 缓存，文案与语言一致。
7. 服务端返回中文错误时，界面显示映射后的英文，且错误码可查。
8. 门禁在故意插入裸中文、占位符不对称、未登记动态族三种情况下均能 fail。

---

## 6. BFF 契约（/m/api）

唯一入口，前端不直连插件端点；服务端聚合，首屏一个请求。

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/m/api/overview` | GET | 指数 + 今日研判汇总 + 任务条 + 自选前 3 + 未读角标，单请求 |
| `/m/api/watchlist` | GET | 归一化 `directionScore/divergence/drivers/derived`，带 `all_dates=1` |
| `/m/api/signals/today` | GET | `latest_per_symbol=1&all_dates=1`，输出 camelCase |
| `/m/api/quotes?symbols=` | GET | 批量报价，避免 N 次请求 |
| `/m/api/analysis/jobs` | POST/GET | 只建异步任务，禁同步 `/api/analyze` |
| `/m/api/documents` | GET | 产物/知识库/邮件附件三分段，元数据带 `stale` |
| `/m/api/mail/accounts` | GET | 只回 `id/name/email/is_default`，绝不回密码 |
| `/m/api/connection` | GET | 实例、路由、延迟、最后同步、插件健康 |

约定：统一 `{ok,data,error,meta}`；`meta.ts` 为服务端时间；断连时返回上次快照并标 `stale=true`；分页游标不透明；错误码与内核一致，不二次发明。

---

## 7. 交付阶段

| 阶段 | 内容 | 完成判据 |
| --- | --- | --- |
| P0a（不依赖中继） | 5 Tab 骨架、连接态机、overview BFF、配对页 6 位码主路径、明暗主题、i18n 底座（键架构 + 术语表 + 门禁 + 首屏内联键） | 局域网 HTTPS 网关下 19 条验收通过；i18n 门禁 6 项全绿 |
| P0b（中继与账户） | 中继票、云端会话、实例列表与认领、订阅闸、桌面配对页 | 4G 中继全链路 + 五态切换通过 |
| P1（打磨） | 语音三件小事、任务内联展开、全局搜索、邮件多账户、英文排版与术语回归走查 | 语音离线可用、搜索覆盖五类对象、英文六页无溢出 |

每阶段独立可回滚；P0b 上线前必须先完成“新版桌面发版 + 存量升级”，否则权益闸③不能开。

---

## 8. 风险与待拍板

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 中继无 systemd 托管 | 机器重启后不自启 | 补 unit，加存活告警 |
| 60s 票续签风暴 | 弱网下换票级联 | 换票 single-flight + 提前 10s 续 |
| SSE 穿中继 | 长连被代理切断 | nginx 已 3600s；补心跳与断流重连 |
| 分支不对齐 | 壳层拉起逻辑丢失 | 基于 `feat/flex-signal-*` 开发或先合入 |
| 主题硬编码回流 | 浅色下出现深色块 | CI 扫描十六进制色值（白名单除外） |
| 对比度不达标 | 老年用户与户外可读性 | 令牌层统一校验，不做组件级微调 |
| i18n 键爆炸 | 突破 450 键预算，译文质量下滑 | 键预算表 + 抽公共键 + 动态族登记 |
| 中英术语漂移 | 同一概念出现多种译法 | 术语表冻结 + 黑名单扫描 + MR 评审 |
| 英文排版溢出 | 按钮截断、标题撑破卡片 | 5.10 五条约束 + 390px 真机走查 |

待拍板（推荐值）：写权限仅研判/存产物/加自选；邮件只读；图表 lightweight-charts；推送先 Web Push；多品牌零硬编码；信号横向七档尺；云账户与桌面 license 同一 auth-center 账号；App 内不开放注册。

---

## 9. 本轮已交付

- 视觉稿 `docs/tarka-mobile-ui-v1.html` 完成双主题改造：三档切换（顶栏图标、设置·主题、演示按钮）、双套令牌、canvas 联动、首屏防闪烁、`?theme=light` 预览参数。
- 视觉稿完成**移动端 App 内的语言切换**：设置 → 通知与偏好 → 语言（中文 / EN 两段控件），401 条英文字典 + 18 条动态规则。切换走「原文缓存 + 逐节点替换」，不重建页面，Tab / 滚动位置 / 详情页 / 草稿全部保留；`html[lang="en-US"]` 排版收紧（列表右列只留条 + 置信度、研判统计串独立成行）；`?lang=en` 只影响本次预览、不写入本地。
- 已逐页核对中英六页（首页 / 自选 / 详情 / 聊天 / 文档 / 设置）：手机界面内无中文残留，残留仅四类——左侧评审说明面板、用户文件名、语言按钮自称「中文」、隐藏的 `data-keywords` 搜索词。
- 本方案 md 为权威源，同名 html 为渲染件（见文件头 meta）。
- 新增第 5 章 i18n 标准：三套体系收敛口径、locale 归一表、450 键预算、`{{}}` 插值统一、18 条冻结术语、数字与时间格式、不译清单、加载与切换规则、6 项 CI 门禁、英文排版约束与 8 条验收。

**变更记录**

- v1.5：新增 i18n 标准（第 5 章）；版本号与文件名同步为 v1.5；交付阶段纳入 i18n 底座；视觉稿落地 App 内中英切换（401 条字典），并把英文排版三条实战约束回写 §5.10。
- v1.4：重梳结构；更正中继实施状态与分支事实；新增明暗主题规范（第 4 章）；交付阶段改为 P0a/P0b 并行；视觉稿落地双主题。
- v1.3：设置中心、云端账户、三层凭据（专题）。
- v1.2：连接态机、本地语音、配对主路径（专题）。
- v1.1：柔性信号、异步任务、多邮箱、中继外挂（专题）。
