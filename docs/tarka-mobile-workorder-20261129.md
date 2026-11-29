# Tarka 移动端工单 W-20261129-01：客户端能力补齐（P0b 侧）

**日期**：2026-11-29　**仓**：`verorun-mobile`　**依据**：`tarka-mobile-master-plan-v1.5.md`（权威源）＋ v1.3 三篇专题
**性质**：实施工单。只覆盖**本仓客户端侧**可执行项；跨仓依赖（verorun-code / verorun-workplace）单列，不在本工单施工。

---

## 1. 可行性结论

**可行，分层实施。**

1. **本仓可做**：云端会话客户端、中继票注入、语音拆分、全局搜索、存储三级清理。全部是前端契约驱动开发，可像 `overview.js` 一样带 `bff_missing` 式优雅降级——服务端未就绪时不崩溃、显示「桌面端版本较旧」类空态。
2. **明确不做**：多邮箱。产品定位为单用户单邮箱，移动端只读当前默认账户，**不提供账户切换器，也不透传 `account_id`**；服务端 `/m/api/mail/accounts` 与 `mobile_mail.py` 的 `account_id` 均不再作为本工单依赖。
3. **跨仓依赖（阻塞项，不在本工单）**：
   - `verorun-code`：`/m/api/*` BFF 端点（overview 客户端已就绪等服务端）、auth-center `/api/mobile/session|instances|claim|ticket|heartbeat`、`mobile_instances` 表、`mobile_relay.py` 票校验
   - `verorun-workplace`：桌面端配对页 / 出码 UI
4. **前置条件已满足**：5 Tab 骨架、五态连接机、明暗主题、i18n 门禁、6 位码配对均已在主干（`f9b99d7` 及之前）；`npm run sync` 整目录拷贝，新增 `src/ui/` 子目录自动随同步。

## 2. 已完成

| 项 | 提交 | 说明 |
| --- | --- | --- |
| 本地积压改动入库 | `f4bb400` | 握手通过后才落盘配对（假成功修复）、首页市场选择页、解除配对文案 |
| 模块拆分第一期 | `f9b99d7` | `src/ui/markdown.js`（纯 markdown 渲染）、`src/ui/sheet.js`（xlsx 网格，t() 参数注入）；sw v31 预缓存；check-i18n 扫描范围扩至 `src/ui/` |

## 3. 施工批次（每批 ≤3 个文件，独立可验收、可回滚）

### T1 多邮箱 —— 不做（单向声明）

| 项 | 内容 |
| --- | --- |
| 决策 | 单用户单邮箱。多邮箱能力保持隐藏：不实现账户切换器，不传 `account_id`，不请求 `/m/api/mail/accounts`，界面不出现任何「账户」概念 |
| 现状 | 客户端本就没有账户切换 UI；邮件页固定读桌面端当前默认账户，行为保持不变 |
| 声明位置 | 本工单 §1/§3 + master plan；不新增 UI 文案 |
| 验收 | 本批零代码改动；邮件收发链路与改动前完全一致 |
| 依赖 | 无（反向移除了原 `mobile_mail.py` 透传依赖） |

### T2 云端会话客户端 core/cloud.js（1~2 批）

| 项 | 内容 |
| --- | --- |
| 文件 | `src/core/cloud.js`〔新〕、`src/app.js`（设置-账户卡） |
| 内容 | 对接 `/api/mobile/session`、`/api/mobile/instances`、`/api/mobile/instances/claim`；`401 login_required` 映射为「登录已过期」，与设备绑定失效（`auth_invalid`）严格区分；退出登录保留 binding。Cookie 凭据（`credentials:'include'`），不写 localStorage、不进 URL |
| 验收 | 未登录：账户卡变「登录/注册」，业务区锁定；登录态与配对态互不覆盖；服务端缺端点 → 优雅空态 |
| 依赖 | auth-center `/api/mobile/*`（verorun-code） |

### T3 中继票 core/relay.js（1 批，依赖 T2）

| 项 | 内容 |
| --- | --- |
| 文件 | `src/core/relay.js`〔新〕、`src/core/connection.js`（如探测迁移） |
| 内容 | `POST /api/mobile/relay/ticket` 换票；`X-Relay-Ticket` 头注入 `/relay/i/<iid>/*` 请求；60s 票提前 10s 续签 + 换票 single-flight（防弱网级联）；`403 relay_ticket_invalid / 409 instance_offline` 映射到五态机，不跳配对、不清绑定 |
| 验收 | 票过期自动续一次；仍失败 → 「桌面端未连接」横幅；中继失败回落直连 |
| 依赖 | 中继票校验（verorun-code `mobile_relay.py`） |

### T4 语音拆分 voice/（1~2 批）

| 项 | 内容 |
| --- | --- |
| 文件 | `src/voice/engine.js`〔新〕、`src/voice/dictation.js`〔新〕、`src/app.js` |
| 内容 | 按 `tarka-mobile-connectivity-voice-20261126.md` §2.3：可用性解析顺序 `asr/info → 本地缓存 → 包内 manifest → 隐藏`；首次加载真实进度 + 取消；断连时麦克风可用，识别文本进草稿并提示「文字已保留」；常驻「本地识别 · 录音不上传」标识 |
| 验收 | 桌面关机仍可语音；APK 内置模型不被 `/m/asr/info` 闸死；草稿不丢 |
| 依赖 | 无（纯客户端） |

### T5 全局搜索（1~2 批）

| 项 | 内容 |
| --- | --- |
| 文件 | `src/core/search.js`〔新〕、`src/pages/search.js`〔按 app.js 内联页抽〕、`src/i18n/*.json` |
| 内容 | 顶栏搜索入口；标的/产物/文件/邮件/会话五类聚合（BFF 未就绪时逐类降级）；2 字符起搜、300ms 防抖、每类 ≤10 条；最近搜索本地存 8 条；不跨账号不跨实例 |
| 验收 | 每类独立失败不整页报错；切账号/解绑后最近搜索清空 |
| 依赖 | 服务端聚合端点可后行（客户端先按现有端点拼） |

### T6 存储三级清理 + 设置子页完善（1~2 批）

| 项 | 内容 |
| --- | --- |
| 文件 | `src/core/storage.js`〔新〕、`src/app.js`（设置-存储页）、`src/index.html`、`src/i18n/*.json`、`src/sw.js` |
| 内容 | 轻/标准/深三级清理白名单（离线快照 / 快照+会话历史 / +壳与语音缓存）；**任何级别不动 binding 与 IndexedDB 私钥**，解绑才清；`navigator.storage.estimate()` 显示本机总占用；清理后反馈释放量 |
| 验收 | 清「深度」后配对仍有效、免重配；占用数字来自浏览器估算，不编造 |
| 依赖 | 无（纯客户端） |

## 4. 全局约束（每批红线）

1. 零硬编码：品牌走 `/m/brand`，文案走 i18n，键预算 ≤500，术语冻结表生效。
2. 每次改 `src/` 后抬 `sw.js` CACHE 版本并入 `SHELL` 预缓存。
3. 连接态是唯一网络错误出口：新增请求一律经连接态映射，不各自弹错；`401` 才清绑定。
4. commit message 一律英文；每批结束跑 `node scripts/check-i18n.mjs`。
5. 客户端先行的批次必须带「服务端未就绪」降级路径，禁止报错掩盖为空态。

## 5. 跨仓依赖清单（移交 verorun-code / workplace，非本工单）

| 依赖 | 阻塞 | 仓 |
| --- | --- | --- |
| `/m/api/overview` 等 BFF 端点 | T5 联调、首页真数据 | verorun-code |
| auth-center `/api/mobile/*` + `mobile_instances` 表 + 部署码认领 | T2/T3 | verorun-code |
| `mobile_relay.py` 票校验（introspection 方案） | T3 联调 | verorun-code |
| 桌面端配对页 / 出码 UI | 云账户全流程走查 | verorun-workplace |

## 6. 验收基线

- 静态：`node scripts/check-i18n.mjs` 全绿；全部 `src/**/*.js` 通过 ESM 语法装载（Node import 不抛 SyntaxError）。
- 真机：HTTPS 网关 / 中继 / raw http 三来源走查；明暗双主题下新增页面无残留块；英文无溢出。
- 回滚：每批独立 commit，`git revert` 单批可回。

## 7. 待拍板（沿用 v1.5 §8，不阻塞 T4/T6）

写权限边界、图表库、推送通道、中继票校验方式（建议 introspection）、文件删除能力、清缓存口径——P0b 联调前需确认。
