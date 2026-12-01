# Tarka 移动端工单 W-20261129-02：业务模块补齐（替代 W-01）

**日期**：2026-11-29　**仓**：`verorun-mobile`（客户端）+ `VeroRun`（BFF 端点）
**一句话**：W-01 的云端账户/中继票/语音等批次不适用（桌面端不提供这些能力），作废。本工单只做**业务模块**：让自选真正可用、补个股详情、K线图表、标的搜索与知识库。
**依据**：两仓代码实核——BFF 已有 overview/watchlist/quotes/jobs/documents 端点；插件已有 symbol_master.search、kline_service、kb 模块可复用。

---

## 0. 状态

| 批次 | 内容 | 状态 |
| --- | --- | --- |
| B1 核心仓 BFF | `/m/api/search`、watchlist POST/DELETE、`/m/api/stock/<s>/brief`、`/m/api/kline`、`/m/api/intraday`、`/m/api/kb/docs`、`/m/api/kb/search`；`mobile_service.py` 加对应 payload 函数；触点表更新 | ✅ 已完成（py_compile 通过，`feat/mobile-bff-modules`） |
| B2 客户端个股详情 | 详情页升级：报价刷新、信号、研判历史、三模式发起、问 Athena、加/移自选 | ✅ 已完成 |
| B3 客户端 K线/分时 | canvas 自绘（零第三方），分时/日K/周K 三档，501/503 周期置灰 | ✅ 已完成 |
| B4 自选搜索+加自选 | 搜索框接 `/m/api/search`（warming 提示），结果行加自选；详情页加/移自选 | ✅ 已完成 |
| B5 知识库 | 文档页新增「研报」段：kb docs 列表 + 语义检索 | ✅ 已完成 |

客户端提交：`f26c935`（`feat/mobile-p0b-client`）；i18n 门禁 296 键全绿；sw 缓存 v34。

## 1. 核心仓改动清单（B1，已完成）

| 文件 | 内容 |
| --- | --- |
| `plugins/stock_analysis/mobile_service.py` | 新增 `search_payload` / `watchlist_add_payload`（ValueError→400、LookupError→409）/ `watchlist_remove_payload`（幂等）/ `stock_brief_payload`（行情+信号+该标的任务）/ `kline_for_mobile` / `intraday_for_mobile`（异常上抛）/ `kb_docs_payload` / `kb_search_payload` |
| `admin/routes/mobile_api.py` | 上述 8 组路由；K线族按异常类型映射 501/503/502/400；symbol 校验统一 `_valid_symbol` |
| `shared/plugin_access.py` | 触点描述更新（只读聚合 + 两个写入口） |

纪律：写权限仍收口在「发起研判 + 加/移自选」，不开放改信号、改配置；全部端点在 `/m/` scope 内，未扩 `ALLOWED_SCOPE`。

## 2. 客户端批次（本仓）

| 批次 | 文件 | 验收 |
| --- | --- | --- |
| B2 | `src/app.js`、`src/index.html` | 点自选行 → 详情：报价/涨跌/信号条/驱动因子；「发起研判」三按钮可用（幂等复用）；任务历史 10 条；「问 Athena」带标的名 |
| B3 | `src/app.js`（chart）、`src/index.html` | 分时（均价+昨收虚线）/日K/周K 切换；501/503 → 该档置灰；主题切换重绘；空态不画假轴 |
| B4 | `src/app.js` | 搜索 ≥2 字符防抖；warming 提示；加自选 409 →「已在自选」；详情页加/移自选与列表同步 |
| B5 | `src/app.js`、`src/index.html` | 研报列表（状态/条数）；检索返回片段；503 →「知识库不可用」 |

## 3. 全局约束（不变）

- 零硬编码、i18n 键预算 ≤500、门禁全绿；改 src 后抬 sw CACHE；401 才清绑定；commit 英文。
- 客户端对未部署端点一律优雅降级（404/501 → 置灰/空态），不报红。
