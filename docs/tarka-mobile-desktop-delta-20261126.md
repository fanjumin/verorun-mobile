# 桌面端 11-26 增量评审：移动端可借鉴什么

**对比对象**：`feat/ui-v3`（11-20）→ `origin/feat/flex-signal-ui-20261125`（11-26）
**结论**：这一轮更新里，真正值得移动端吸收的是 **5 件事**：7 档柔性信号、异步任务化、总览「一主五辅」、中继外挂、多邮箱。半环仪表、6 卡密度、热力图这类桌面表达，不照搬。

> **落地状态（2026-11-26）**：已回填主方案 `tarka-mobile-refactor-plan-v1.md`（v1.2）与视觉稿 `tarka-mobile-ui-v1.html`；本文保留逐条审计依据。

---

## 1. 最大增量：从「买/持/卖」升级为 7 档柔性信号

**桌面端做了什么**

- 新增 `src/services/flexSignal.ts`（纯 TS，无 React）与 `FlexSignalGauge.tsx`。
- 信号不再只有 `buy|sell|hold`，而是方向分 `-1 ~ +1`，切 7 档：

  | 分值 | 标签 |
  | --- | --- |
  | ≥ +0.67 | 强烈看多 |
  | +0.33 ~ +0.67 | 温和看多 |
  | +0.10 ~ +0.33 | 偏多震荡 |
  | -0.10 ~ +0.10 | 中性观望 |
  | -0.33 ~ -0.10 | 偏空震荡 |
  | -0.67 ~ -0.33 | 温和看空 |
  | ≤ -0.67 | 强烈看空 |

- 数据契约为三组字段：`directionScore / direction_score`、`confidence`、`divergence`、`drivers[]`；后端没下发时由旧枚举确定性派生，并用 `derived=true` 明示「不是后端方向分」。
- 自选列表把「信号 + 置信度」合并成一列：上排 8px 双向刻度条，下排「档位标签 + 置信度」。
- 详情页按数据类型换图：技术/LLM 用半环，情绪面用双极刻度带（低置信空心标记），基本面根本不给方向分，改画 0~100 估值分位条。
- 总分 `sa_analysis_result.score` **明确禁止**当方向分：技术是 0~100、情绪是 -1~+1、基本面是「越低越便宜」，口径混杂。这个坑已经被写进 `flexSignal.ts` 头注释。

**移动端怎么借**

1. **共享纯逻辑，不共享组件**。把 `flexSignal.ts` 原样（或改成 `.js`）放进 `src/core/flexSignal.js`，阈值、派生、过滤带三处只保留一份实现；`FlexSignalGauge`（718 行 React/SVG）不搬。
2. **列表用 8px 紧凑条**，规格直接对齐桌面：轨道 8px 高、4px 圆角、中线 2px、填充最小 3px、数值 10px 等宽。手机行高 52px 放得下，右侧 68～88px 列即可。
3. **详情用横向七档刻度尺，不做半环**。半环在 390px 宽上要占 180px 高，且指针会压住分数；横向尺与列表视觉同源，拇指扫描更快。细节展开才显示「置信 / 分歧 / 阶段」。
4. **低置信与派生必须可见**：`confidence < 0.35` 时标记改空心、加「低置信」；`derived=true` 时详情标注「由枚举派生」，不能把 buy 84% 直接画成「强烈看多」还假装是连续分。
5. **筛选改三档带**：`|score| ≥ 0.15` 才进「看多/看空」，其间为「观望」；后端没分时回退旧枚举。现有「买/卖/告警」chips 要改。

**对接口的影响**

| 位置 | 桌面真实字段 | 移动 BFF 归一化 |
| --- | --- | --- |
| `GET /api/signals/today` | `direction_score`、`divergence`、`drivers`（snake_case） | 统一输出 `directionScore/divergence/drivers` |
| `GET /api/signals/summary` | `top[].directionScore`、`kind`（camelCase） | 同上，补 `kind` |
| `GET /api/jobs/<id>` 结果 | `signal.directionScore`（camelCase） | 同上 |
| `data.valuation` | `pe_percentile_5y`、`pb_percentile_5y`、`pe_min_5y`… | 基本面卡专用，不塞进方向分 |

另外新增 `all_dates=1`（配合 `latest_per_symbol=1`）：当日没新信号时仍显示「最近一次研判」，否则自选整列都是「未分析」。这是移动端必须用的参数——列表不能空一屏。

---

## 2. 总览改成「一主五辅」，不是六等分

**桌面端做了什么**

- `v3-g6-hero`：今日信号卡占 2fr，其余 5 张各 1fr；首屏先看到「今天有几个信号」，再看零散指标。
- SSE 状态、搜索、刷新从页头挪到标题下的一条工具行；页头只留标题、副题、更新时间。
- 指数卡改成 auto-fit，并挂了真实 30 日 `kline` 迷你线；4/5/6/8 个标的都铺满，不再半行空缺（`TK-003`）。

**移动端怎么借**

- 首页已经是「今日研判」主卡 + 自选列表，方向是对的；**不要再加一排 4 个小指标**。要加就加一条 7 日信号总量迷你线（`signals/summary.days` 已有），不额外发请求。
- 页头保持「品牌 + 连接状态 + 头像」，搜索放自选页，刷新走下拉；不要学桌面把工具塞回页头。
- 指数卡的 30 日迷你线**不要放首屏**：3 个指数 = 3 次 kline，直接违反「首屏 1 个请求」。放到「市场」二级页或 P2 的 BFF 聚合里再说。

---

## 3. 同步 `analyze` 被废弃，全部走异步任务

**桌面端做了什么**

- `StockDetailPage` 原来 `Promise.allSettled([fetchAnalyze×3])`，现在改成 `createAnalysisJob` 三条 + 每 2s 轮询 + 180s 截止；理由是同步长请求占满 waitress 线程，会拖垮 `/health` 探活，触发内核自愈强杀。
- 新增 `runId` 守卫：切标的时旧轮询结果直接丢弃，不覆盖新页面。

**移动端怎么借**

- **移动端禁止调用 `/api/analyze` 同步端点**，一律 `POST /api/jobs` 或 research/discuss；BFF 的 `/m/api/analysis/jobs` 就是这个唯一入口。
- 2s 轮询、180s 截止、切页取消（AbortController）、同一标的同一 lens 只允许一个在途任务。
- **不要学桌面在页面打开时自动发 3 个任务**。手机先读「最近一次结果」，只有点「重新研判」才入队；否则每次点进个股都在桌面排队三单。
- 任务状态只回 `status/pct/result`；结果正文截断到 3 条理由 + top3 驱动因子，全文走文档预览。

---

## 4. 中继外挂：手机不再只能同 Wi-Fi

**桌面端做了什么**

- `local-core-manager` 在核心 running 后异步拉起 `tools/relay_agent.py`，环境变量三件套 `MOBILE_RELAY_ENABLED/URL/SECRET`，fail-open，独立生命周期，断线重连 ≤30s。
- `/m/pair/code` 的 `pair_payload` 里 `bases` 在配置了中继时变成 `[relay, ...lan]`，优先 https 中继；没配就只有局域网。
- 桌面配对卡明确写了：**局域网 http 下摄像头被规范禁用，扫码只在 https 网关可用，6 位码手输是主路径**。

**移动端怎么借**

- 配对页主路径改成「输入 6 位码」，扫码作为 HTTPS 环境下的增强；但注意 **raw `http://IP` 页面连 6 位码也不能配对**（`ensureKeypair()` 要求 `crypto.subtle`），所以真实路径是 HTTPS 网关 / 中继 / APK，页面上要写清这一点。
- 连接层按 `bases` 顺序探测，记住上次成功基址；失败时自动降级到下一个，不要一失败就弹「网络异常」。
- 「我的」里显示当前路由：直连 18ms / 中继 62ms，并允许手动切换；中继断线时明确说「桌面端可能已退出，中继在重连」。
- 桌面未付费时 `/m/pair/code` 返回 403 `mobile_requires_paid`；手机端只会遇到「码无效/过期」，文案要说「请在桌面端开通移动端授权后重新出码」，不要循环重试。

---

## 5. 多邮箱：移动端现在是「只看第一个账户」

**桌面端做了什么**

- 邮箱设置升级为多账户管理，收发件、草稿、附件、模板都带 `account_id`；插件 `fetch_inbox(page, per_page, keyword, account_id)` 已支持。
- 但 `admin/routes/mobile_mail.py` 仍只传 `page/per_page/keyword`，没有 `account_id`。

**移动端怎么借（这是一个缺口，不只是借鉴）**

- 新增 `GET /m/mail/accounts`：只回 `id/name/email/is_default`，**绝不能回 smtp_pass**。
- `/m/mail/inbox`、`/m/mail/<uid>`、`/m/mail/attachment` 全部接受 `account_id`；UID 只在账户内唯一，切换账户必须同时切换 uid 来源。
- 首页未读角标按账户分组：「工作 2 · 个人 1」，点开进邮件页默认当前账户。
- 自动模板、发信、草稿仍然不接——移动端保持只读。

---

## 6. 配色与「不伪造精度」的规则，值得抄进设计规范

- 7 档色带全部用**实色**向中性灰过渡，禁止红绿直接插值（桌面实测会在 0 分附近混出橄榄灰）。
- 越靠两端颜色越沉（端档 88% + 12% 灰），中性带固定 12% 灰。
- 没有数据一律 `null` → 显示 `--`，不补 0；派生分不判「阶段」，避免把枚举硬说成「切换期」。
- 图必须有 `role="img"` 与可读标签（例如「偏多震荡 +0.42，置信度 78%」），手机读屏才有意义。

---

## 7. 明确不借的

| 桌面做法 | 不借原因 |
| --- | --- |
| 半环仪表（`FlexSignalGauge` 全量态） | 占高、指针压字；手机用横向七档尺 |
| 6 张等分 KPI + 板块热力图 | 6 寸屏塞不下；首页只留一个主卡 |
| 进入个股自动发 3 个分析任务 | 手机上每次进页都排队，代价太高 |
| 设置中心 / 凭据保险库 / 配置包 | 管理动作留桌面，手机不碰密钥 |
| 邮件模板与发信 | 只读定位不变；回复另立项目 |

---

## 8. 对现有移动方案的具体改动

| 现有条目 | 改为 |
| --- | --- |
| `/m/api/watchlist` 返回 `signal/confidence` | 增加 `directionScore/divergence/drivers/derived/labelKey`；用 `all_dates=1` |
| `/m/api/signals/today?latest=1` | `latest_per_symbol=1&all_dates=1`；字段归一化 |
| `/m/api/analysis/jobs` 的 `kind=analyze` | `scope=full\|technical\|fundamental\|sentiment`；禁同步 `/api/analyze` |
| 个股详情的「AI 研判」单卡 | 技术/情绪/估值三视角；估值走分位条，不给方向分 |
| 自选筛选「买/卖」 | 「看多/观望/看空」三档带（±0.15），告警单独入口 |
| 邮件只读 3 个端点 | 加 `/m/mail/accounts` 与 `account_id` |
| 配对「扫码」 | 6 位码主路径 + 扫码增强 + 中继/局域网提示 |
| 设计 token | 增加 `--flat` 与 7 档 tint；禁止红绿直插 |

---

## 9. 验收补充（在原有 10 条之外）

1. 老数据 `direction_score=null` → 条形由枚举派生，详情出现「由枚举派生」，不得显示「极端区间」。
2. `direction_score=0` → 中性、无填充（或仅 3px 中线标记），不画成偏多。
3. `confidence=0.30` → 空心标记 + 「低置信」，不按 84% 的视觉强度画。
4. 基本面结果 → 只有估值分位条，没有方向分；分位缺失显示「--」。
5. `all_dates=1` → 当日无信号的自选行仍显示最近一次研判与相对时间。
6. 中继未配置 → 配对页提示同 Wi-Fi；中继已配置 → bases 首项为 relay，健康页显示「中继」。
7. 多邮箱 → 切换账户后列表/正文/附件 UID 不串；接口不回密码字段。
