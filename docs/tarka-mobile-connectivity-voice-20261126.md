# 移动端能力复核：扫码配对、本地语音、桌面不可达

**日期**：2026-11-26　**对象**：`verorun-mobile`（PWA / Android 壳）　**性质**：代码审计 + 重构约束，不改现有实现

**一句话**：移动端已经有两项被低估的能力——安全配对与本地语音；但“桌面端不可达”目前只在启动时判一次，且提示把“没网”和“连不上桌面”混在一起。重构必须先补连接态，再谈信号。

---

## 1. 扫码配对：能力完整，主路径要改

### 1.1 真实链路（代码为准）

```
桌面端「移动端配对」页
  └─ POST /m/pair/code → {code, expires_in, instance_id, lan_urls, relay_url, pair_payload}
       └─ 二维码内容 = pair_payload = {v, code, iid, bases, relay}

手机（已打开 /m/ 页面）
  ├─ 手输 6 位码 / 扫码读出 payload / 旧格式 #pair=123456
  ├─ ensureKeypair()：WebCrypto Ed25519，私钥重导为 non-extractable 存 IndexedDB
  ├─ POST /m/pair/claim {code, device_name, pubkey}
  │     └─ 返回 binding_id / device_token / instance_id
  ├─ 选基址：https 页面 → relay 或 https base；http 页面 → http base
  └─ 握手：POST /m/auth/challenge → 本地签 nonce → POST /m/auth/verify
        └─ 服务端与本地 instance_id 必须一致，否则 instance_mismatch
```

**已核实的实现点**

- 私钥不可导出：`binding.js` 生成可导出密钥对后，立刻把私钥重导为 `extractable=false` 再存 IndexedDB；浏览器清数据 = 重新配对。
- 换机必失败：`instance_id` 同时存在绑定记录与服务端 token 里，每次握手双向比对。
- 扫码不是“打开网页”，而是**在当前页面里读参数**：PWA 必须从 https 源加载，桌面端局域网只有 http，扫码只负责把码和可达基址填进表单。
- 扫码基址选择已经处理了混合内容：https 页面只认 relay/https，http 页面优先 http；`relay` 必须拼成 `/relay/i/<iid>`，裸中转站不算。
- 旧格式 `#pair=123456` 仍可用，只填码、地址留空。
- 失败分流存在：`instance_mismatch` → 重新配对；`instance_offline` → 中继客户端未启动；`mobile_requires_paid` → 付费闸。

### 1.2 三个需要改的地方

| 问题 | 代码事实 | 后果 | 重构动作 |
| --- | --- | --- | --- |
| 文案把扫码说成主路径 | `pair.scan = 扫码配对（推荐）`、`pair.hint` 也是“最省事的是扫码” | 局域网 http 下摄像头被规范禁用，用户点进去只得到“不支持扫码” | 改成 **6 位码主路径**；扫码文案改成“HTTPS/中继下可用” |
| http 下仍展示扫码按钮 | `openScan()` 先查 `navigator.mediaDevices`，没有就报 `pair.scanUnsupported` | 用户以为是手机坏了，实际是协议限制 | `isSecureContext` 为 false 时直接隐藏扫码，或置灰并写明“需 HTTPS 或中继” |
| 地址输入对普通用户过重 | `pair-addr` 与码同列展示 | 用户不知道 IP/端口，容易填错 | 折叠到“高级：桌面端地址”，默认留空=当前页/扫码带入 |

**关键纠正**：6 位码也不是“局域网 http 的救星”。`binding.js` 的 `ensureKeypair()` 要求 `window.isSecureContext`，raw `http://192.168.x.x` 下 `crypto.subtle` 不可用，配对按钮会直接提示“浏览器不支持 Ed25519”。所以真实可选路径只有三条：**HTTPS 网关、中继、APK（固定 HTTPS HOME_URL）**；6 位码是在这些安全来源上的主路径。

### 1.3 配对页建议结构

1. 标题：配对你的桌面端。
2. 第一步：6 位配对码（大号等宽数字、`autocomplete=one-time-code`、自动聚焦）。
3. 第二步：可选设备名（默认手机型号）。
4. 主按钮：开始配对。
5. 次级：扫码配对（仅安全上下文显示，附“HTTPS/中继可用”）。
6. 说明：用桌面端提供的 **HTTPS 网关**打开，或让桌面端开启中继；raw `http://IP` 只能浏览、不能配对（没有 WebCrypto）。码 2 分钟有效；未订阅会提示去开通。
7. 高级折叠：HTTPS 网关/中继地址（不接受 http 地址，混合内容会被浏览器拦）。

**不要做的事**：网络失败时把用户踢回配对页。只有 `401 / binding revoked / instance_mismatch / 私钥丢失` 才重新配对；连不上是连接态问题。

---

## 2. 本地语音：模型在包里，能力被远端闸住

### 2.1 真实实现

- 引擎：`vosk-browser`（WASM），模型：约 43MB 中文小模型；**本地推理，录音不上传**，只当输入法。
- 入口：`initAsr()` 请求 `GET /m/asr/info`，返回 `{ready, engine, model}`；`ready=false` 时麦克风按钮不显示。
- 加载：`loadEngine()` 动态插入 `engine` 脚本 → `Vosk.createModel(modelUrl)` → `new KaldiRecognizer(16000)`。
- 采集：`AudioContext({sampleRate:16000})` + `ScriptProcessor(1024)`，单声道；浏览器不认 16k 时用线性重采样兜底。
- 出字：`result` 事件累加定稿，`partialresult` 显示尾巴；结束调用 `retrieveFinalResult()`，最多等 1.2 秒。
- 写入：识别文本插入聊天输入框，**不自动发送**；发送仍由用户点按钮。
- APK 内置：`brand.json` 的 `asr.builtin=true` 时，`build.py` 把 `brands/<id>/asr/` 打进 `assets/asr/`；`MainActivity.shouldInterceptRequest` 只拦截 `HOME_HOST` 下 `/m/asr/<单段文件名>`，命中直接返回，未命中回落网络。
- 缓存：命中响应 `Cache-Control: public, max-age=604800`；PWA 首次仍要下 43MB，之后由 SW/HTTP 缓存。

### 2.2 四个真实缺口

1. **本地能力被远端闸住**：`initAsr()` 只要 `/m/asr/info` 失败就 `return`，麦克风永远不出现。桌面端不可达时，明明模型已在 APK 里，却不能用语音。
2. **首次 43MB 没有进度**：`voice.loading` 只有一句“正在准备（首次约 43MB）”，没有百分比、没有取消；弱网下用户不知道是在下载还是卡死。
3. **内置资源只在 APK + HOME_HOST 生效**：浏览器 PWA、或页面从中继域名打开时，仍走网络下载；`assets` 命中不了。
4. **语音与发送耦合**：桌面端断连时，语音仍可转文字，但发送按钮被禁用；当前没有“先存草稿、恢复后发送”的明确提示，用户容易以为识别失败。

### 2.3 重构建议

- 拆成 `voice/engine.js`（引擎/模型解析、加载、缓存）与 `voice/dictation.js`（采集、识别、波形、收尾），`chat.js` 只接收文本。
- **可用性解析顺序**：`/m/asr/info` → 最近一次成功的 info 缓存（IndexedDB/localStorage）→ 包内 `manifest.json`（APK 内置时）→ 都没有才隐藏麦克风。
- APK 内置时，`MainActivity` 除 `/m/asr/<file>` 外再提供一个静态 `/m/asr/manifest.json`（或注入 `window.__VR_ASR_BUILTIN__`），让 `initAsr()` 不依赖桌面端。
- 首次加载显示真实进度（能拿到 `Content-Length` 时）+“取消”；下载完成前不阻塞输入。
- 断连时麦克风保持可用，识别完在输入框上方提示“文字已保留，桌面端恢复后可发送”；发送按钮禁用但不清空草稿。
- 隐私标识常驻：`本地识别 · 录音不上传`，不要只写在 README。

**边界**：语音只解决“输入”，不解决“回答”。LLM、信号、研报仍在桌面端；因此语音离线可用，不等于会话离线可用。

---

## 3. 桌面端不可达：当前只判一次，提示混在一起

### 3.1 现状审计

- `resolveBase()` 在启动时按 `home → relay` 各探 800ms，都不通就 `runtime.offline = true`。
- `runtime.offline` 只在 **启动** 与 **手动重试** 时赋值；会话中途 fetch 失败不会翻转状态。
- `syncSendState()` 只根据 `runtime.offline` 禁用发送；中途断连时按钮仍可点。
- 聊天流异常分支：`!navigator.onLine` → “网络中断”；否则直接显示 `err.message`（常见是 `Failed to fetch`）。
- `window.addEventListener('online', ...)` 只隐藏横幅，**不重新探测桌面端**；手机有网不等于桌面端可达。
- `index.html` 有两个 `id="offline"`：一个有“重试”的 `offline.text`，一个是通用 `offline.banner`；`$()` 只拿到第一个，第二个永远无法独立控制。
- 文案把两种故障混为“离线”：手机没网、桌面端关机/中继掉线，用户看到的都是“恢复网络后可继续”。

### 3.2 连接态机（五个状态，互斥）

| 状态 | 判定 | 用户看到的 | 允许的操作 |
| --- | --- | --- | --- |
| `ok` | `/m/instance` 通且 `instance_id` 一致 | 顶栏“直连 18ms”/“中继 42ms” | 全部 |
| `browser_offline` | `navigator.onLine === false` | “手机没有网络，检查 Wi-Fi/流量” | 只读缓存 |
| `desktop_unreachable` | 手机有网，但 home/relay 都探不通，或请求网络层失败 | “桌面端未连接 · 最后同步 09:31”，带“重试/查看缓存” | 只读缓存；禁止发送、发起任务、加自选 |
| `plugin_degraded` | 桌面端通，但投研插件 503 / `needs_config` / 信号接口报错 | “桌面端在线，投研服务暂不可用” | 其他模块可用；信号区显示旧快照 |
| `auth_invalid` | 401 / binding revoked / instance_mismatch | “绑定已失效，请重新配对” | 跳配对页，不是离线 |

**原则**：`desktop_unreachable` 用琥珀色，不用红色；它不是错误，是“第二块屏暂时够不着第一块屏”。`auth_invalid` 才用红色并阻断。

### 3.3 提示放在哪

1. **全局横幅**（顶栏下方，常驻，不自动消失）：一行主文案 + 一行细节 + 右侧“重试”。
   - 主文案：`桌面端未连接`
   - 细节：`最后同步 09:31 · 直连/中继均未响应`
   - 重试：点击后按钮转“正在重试…”，8 秒超时，失败保持横幅。
2. **首屏卡片内联态**：指数/自选/信号区显示 `缓存` 角标与最后同步时间，数值降透明度，不显示“加载中”。
3. **写操作就地禁用**：发起研判、加自选、发送、存产物按钮置灰，旁边一句“桌面端恢复后可操作”，不弹 toast。
4. **连接详情**（我的/诊断）：当前基址、直连/中继、最近一次成功、失败次数、重试。
5. **恢复时**：自动刷新首屏；若从直连切到中继，轻提示“已切换到中继 · 42ms”，不重复弹窗。

### 3.4 检测规则（前端能做的）

- `apiFetch` 统一包一层：`fetch` 抛 `TypeError`/网络错误 → `markUnreachable('network')`；`502/503/504` 且响应非 JSON → 视为桌面不可达；响应 JSON 带 `needs_config`/插件错误 → `plugin_degraded`。
- 请求失败不要立即清缓存；先标记 stale，再后台重试。
- 重试节奏：5s → 15s → 30s → 60s 封顶；页面隐藏暂停；用户点“重试”立即探一次。
- 恢复判定必须打 `/m/instance` 并比对 `instance_id`，不能只看 `online` 事件。
- 401 单独处理：清绑定、进配对页；其余网络错误绝不清绑定。

### 3.5 各模块的断连表现

| 模块 | 断连时 | 恢复后 |
| --- | --- | --- |
| 首页总览 | 显示上次快照 + `缓存` 角标；不转圈 | 自动刷新，时间更新 |
| 自选/信号 | 保留上次 7 档条；筛选可用（本地过滤），但“加自选”禁用 | 重新拉 `watchlist` + `signals/today` |
| 个股详情 | 报价/K 线显示最后缓存；`发起研判` 禁用 | 允许重新研判，先读上次结果 |
| 分析 | 运行中任务显示“桌面端未连接，进度暂停”；不伪造进度 | 恢复轮询；超过 180s 标“结果未知，可重查” |
| 文档 | 已缓存元数据可看；未缓存正文提示“需连接桌面端” | 正常预览/下载 |
| 邮件 | 显示上次列表；正文/附件不缓存，点开提示需连接 | 重新拉账户与收件箱 |
| 对话 | 输入框与语音可用，发送禁用；草稿保留 | 可继续发送，不丢上下文 |
| 语音 | 本地识别可用；完成后提示“文字已保留” | 直接可发送 |

### 3.6 文案（可直接用）

- 主：`桌面端未连接`
- 副：`最后同步 09:31 · 直连 192.168.1.5:8084、中继均未响应`
- 操作：`重试` / `查看缓存`
- 恢复：`已重新连接 · 直连 18ms`
- 插件故障：`桌面端在线，投研服务暂不可用`
- 手机没网：`手机没有网络，检查 Wi-Fi 或流量`
- 绑定失效：`绑定已失效，请重新配对`

---

## 4. 对重构方案的影响

| 文件 | 改动 |
| --- | --- |
| `src/core/connection.js` | 基址探测 + 连接态机 + 订阅 + 退避重试；不再只由 boot 调用 |
| `src/core/api.js` | 统一 fetch 包装：网络错误/5xx 映射到连接态；401 单独走配对 |
| `src/voice/engine.js` | `asr/info` 解析、缓存、内置 manifest 回退、加载进度 |
| `src/voice/dictation.js` | 采集/识别/收尾/波形，向 chat 只交文本 |
| `src/pages/pair.js` | 6 位码主路径；扫码按安全上下文显示；高级地址折叠 |
| `src/pages/home.js` | 首屏内联 `缓存` 角标 + 最后同步 |
| `src/core/store.js` | 快照带 `last_sync` / `route` / `stale`，断连只读 |
| `android/MainActivity.java` | 内置 ASR 时补 `/m/asr/manifest.json` 或注入 builtin 标志 |
| `i18n/*.json` | 新增连接态文案；删除重复 `offline` 语义 |

**验收补充**

1. 飞行模式 → 横幅“手机没有网络”，不是“桌面端未连接”。
2. 手机有网、桌面关机 → 横幅“桌面端未连接”，首屏出缓存与最后同步时间。
3. 会话中途拔网 → 发送按钮立即禁用，草稿与语音文本保留；恢复后可直接发送。
4. 桌面端恢复 → 自动探测成功，横幅消失，首屏刷新一次，不跳配对页。
5. 401 → 才进配对页；网络失败绝不进配对页。
6. APK 内置语音 + 桌面端关机 → 麦克风仍可用，识别文本进入输入框；发送提示“桌面端未连接”。
7. raw `http://IP` 页面 → 配对入口明确写“需 HTTPS 网关或中继”，不展示可点击的扫码/配对；HTTPS 页面 6 位码可完成。
8. HTTPS 页面手填 http 地址 → 直接提示“混合内容会被拦截”，要求 https/relay，不发起必然失败的请求。

---

## 5. 优先级

- **P0（先于信号）**：连接态机 + 横幅 + 缓存只读 + 中途失败翻转 + 去掉重复 `offline`。
- **P0（配对）**：6 位码主路径、扫码按安全上下文、失败分流文案。
- **P1（语音）**：`asr/info` 缓存与内置 manifest 回退、首载进度、断连草稿提示。
- **P1（信号）**：所有信号卡接入同一连接态，不各自弹错。
