# verorun-mobile

[English](README.md) | 简体中文

VeroRun 移动端（PWA）前端仓。手机浏览器打开 `https://<核心仓域名>/m/` 即用，可「添加到主屏幕」，不经过应用商店、不需要二次审核、不发版即可更新。另有可选的 **Android WebView 壳**（`android/`），用于离线语音与局域网直连。

它只负责**界面**；对话、Agent、知识库、登录全部由核心仓（`VeroRun`）提供。两者通过以下约定耦合：

| 约定 | 方向 | 说明 |
| --- | --- | --- |
| `GET /m/brand` | 本仓 ← 核心仓 | 品牌名 / 描述 / 图标 / 主题色 |
| `GET /m/instance` | 本仓 ← 核心仓 | 连通性探针 + 主 Agent 显示名 `agent_name`（缺失时界面回退中性「助手」，不写死任何 Agent 名） |
| `POST /admin/agent-matrix/chat/stream` | 本仓 → 核心仓 | SSE 流式对话（带 `sso_token` cookie） |

| 项 | 值 |
|---|---|
| PWA `package.json` 版本 | `0.4.0` |
| 界面 `APP_VERSION` 显示 | `1.0.0`（与桌面 1.0.0 基线对齐，见 §十六 已知口径差异） |
| Android `tarka` 品牌包 | `version_name 1.0.0`、`version_code 4`，应用名「塔卡智能」，包名 `cn.tarka.agent` |
| 内核基线 | `VeroRun` `0.71.1` |
| 相关文档 | [docs/](docs/)（移动端规划与工单）· 桌面文档 `verorun-workplace/docs/README.md` |

---

## 一、为什么单独一个仓

核心仓是 Python 服务，桌面仓是 Electron 壳，移动端是纯静态资源。三者发版节奏完全不同：移动端改一个像素不该牵动 Python 依赖。分仓后：

- 本仓只管 `src/` 与构建，`npm run sync` 把产物拷进核心仓 `admin/static/mobile/`；
- 核心仓的 `admin/routes/mobile.py` 只认那一个目录，**不反向依赖本仓**；
- 核心仓的 `.gitignore` 忽略 `admin/static/mobile/`，产物不污染它的提交历史。

---

## 二、目录

```
src/
  index.html          结构。所有可见文案留空，由 JS 注入
  app.css             样式。明暗两套令牌，只消费 CSS 变量，不写死品牌色
  app.js              逻辑。品牌拉取 / i18n / SSE 流式 / 本地会话
  theme.js            明暗主题：跟随系统 / 浅色 / 深色，首帧不闪
  conn.js             连接五态（connecting/direct/relay/degraded/offline）
  overview.js         首屏聚合 /m/api/overview：TTL 缓存 + 离线快照
  sw.js               Service Worker。只缓存 /m/ 下的静态壳，接口不缓存
  core/storage.js     本地持久化辅助
  i18n/
    zh-CN.json        中文文案
    en-US.json        英文文案（键必须与 zh-CN 一一对应）
scripts/
  sync.mjs            同步到核心仓 admin/static/mobile/
  preview.mjs         本地预览（零依赖，带假 SSE 回放）
  check-i18n.mjs      i18n 门禁：键对称 / 占位符 / 术语 / 引用完整
android/              WebView 壳（build.py 单脚本，无 gradle）+ brands/<id>/brand.json
brands/tarka/         塔卡品牌包（应用名、包名、版本、主题、图标、启动画面）
docs/                 移动端总体规划与工单
```

没有 `node_modules`，没有构建步骤——`src/` 就是产物。少一层工具链，少一类「本地能跑线上白屏」。

---

## 三、命令

```bash
node scripts/preview.mjs          # http://127.0.0.1:8788/m/  看界面，无需核心仓
node scripts/sync.mjs             # 同步进 ../VeroRun/admin/static/mobile/
node scripts/sync.mjs --target D:/Sites/VeroRun
npm run check                     # 语法检查
npm run check:i18n                # i18n 门禁（提交前必过）
npm test                          # check + check:i18n
python android/build.py --brand brands/tarka   # 构建 Android 品牌 APK
```

预览参数：`--port 9000`、`--profile <brand>`、`--no-bff`（模拟桌面端版本较旧，`/m/api/overview` 回 404）、`--require-bind`（登录探针 401，用来验配对页）。`VERORUN_CORE=<核心仓路径>` 指定要读哪一份品牌配置。

预览服务器会用核心仓里**真实的** `static/brand/<profile>/brand.json` 与 `i18n/*.yml`，所以换品牌后能立刻看到效果；对话部分是假的 SSE 回放，只为验收流式渲染与排版。

---

## 四、零硬编码：三条硬规矩

### 1. 品牌不写死

页面里没有一处实例品牌名。名称、描述、图标、主题色全部来自 `GET /m/brand`：

```
system_config.brand_profile = <profile>
        ↓
static/brand/<profile>/brand.json   ← 图标文件名、主题色、i18n key
        ↓
i18n/zh-CN.yml: brand.<profile>.name = <品牌名>
        ↓
GET /m/brand  →  { name, description, theme_color, icons }
        ↓
app.js 注入 document.title / meta / CSS 变量
```

换品牌 = 在核心仓新建 `static/brand/<id>/` + 补 3 个 i18n key + 改一行 `system_config`。**本仓一行代码都不用动。** 详见核心仓 `static/brand/README.md`。

`index.html` 的 `<title>`、`<meta name="theme-color">`、图标 `<link>` 都是空的——写死任何一个，「一个仓服务多个品牌」就失效了。

### 2. 文案走 i18n

`src/i18n/*.json` 里没有一句文案出现在 `.js` 里。取词失败时依次退到英文、再退到 key 本身：宁可界面上露出 `empty.title`，也不要空白——空白会让问题变成「页面是不是挂了」。

- 支持中/英两种，键必须一一对应（`npm run check:i18n` 会挡）；
- 语言在「我的 → 语言」里切，立即生效并记住；`?lang=en` 只用于预览，不改用户设置；
- **不要把一句话拆成多个键再拼**：中文不用空格，英文要空格，拼起来就是 `直连·8 ms` 这种两头不讨好的结果。词组级差异用 `\s` 标记（见 `en-US.json` 里的 `home.unreadBoth`）；
- 中英数量词不同形（`1 new artifact` / `2 new artifacts`），单数单独一支文案，不要在 JS 里拼 `s`。

### 3. manifest 由服务端生成

`/m/manifest.webmanifest` 是动态路由，不是静态文件。静态 manifest 会把 `name` 与 `theme_color` 钉在磁盘上，正好是要消灭的硬编码。

---

## 五、SSE 协议（改动前必读）

`POST /admin/agent-matrix/chat/stream` 的帧有三种，**正文那一种是 JSON 字符串，不是对象**：

```
data: {"type":"run_start","run_id":"abc123"}   ← 首个事件；取消要靠它
data: {"role":"assistant"}                     ← 标记帧，忽略
data: "文本片段"                                ← 注意：JSON 字符串
data: {"type":"cancelled"}
data: [DONE]
```

`handleFrame()` 里必须先 `typeof parsed === 'string'`，否则正文会被当成对象丢掉，表现是「一直在转圈、一个字都不出」。

停止按钮做两件事：先 `POST /agent/cancel {run_id}`（让后端真的停、不烧 token），再 `abort()` 断流。只断流不通知后端，服务端会继续把这一轮跑完。

---

## 六、会话存在哪

存在**这台手机上**（`localStorage`）。后端 `/chat/stream` 是无状态接口，上下文由前端把 `history` 一起带上去，所以：

- 换手机 = 换会话，不会串台；
- 清空浏览器数据 = 丢上下文，符合直觉；
- 一轮回答为空时不入库，避免上下文里出现空 assistant 消息。

---

## 七、PWA 注意事项

1. **页面地址必须是 `/m/`（带尾斜杠）**。Service Worker 的 scope `/m/` 不覆盖 `/m` 本身，页面停在 `/m` 会「SW 装上了、离线还是白屏」且不报错。核心仓已做 302。
2. **改完静态资源要抬 `src/sw.js` 的 `CACHE` 版本号**，否则已装机的 PWA 仍读旧缓存。
3. **局域网 http 下没有 SW**：非安全上下文不注册 Service Worker，页面照常可用，只是不能离线、不能「添加到主屏幕」——页面顶部会自动出一条提示条说明原因。要完整体验就用核心仓的 `tools/lan_gateway.py` 起 HTTPS（自签 CA + 反向代理），手机装一次 CA 即可，详见核心仓 `docs/mobile-lan-https.md`。
4. `/admin/**` 不进缓存——接口与登录页被缓存层搅一次就很难查。
5. 品牌图标在 `/static/brand/` 下，**不在 SW 作用域内**，所以 `sw.js` 在 install 阶段按 `/m/brand` 的返回值预热进缓存，并在 fetch 里放行该前缀。少任何一半，离线时顶栏就是破图。

---

## 八、登录

未登录时不静默失败，直接给登录门，跳 `/admin/login?redirect=%2Fm%2F`。登录成功回到 `/m/`。凭据是核心仓的 `sso_token` cookie（HttpOnly，7 天）。

---

## 九、和微信通道的关系

互补，不是替代：

- 微信 ClawBot：手机上「不用装东西」的入口，受平台限制（10 条主动推送/人/24h、品牌文案不可控）；
- 本 PWA：自有品牌、无配额、可离线壳、可推送（后续接 Web Push）。

两者共用同一个核心仓、同一套 Agent，不重复建设。

---

## 十、附件：上传即投递

手机端**不解析文件内容**。文件上传后落在桌面工作区 `outputs/inbox/`，随消息只带一个 `rel_path`，由桌面端 Agent 用本地工具链处理（它能开 Office、能跑脚本、能读整个工作区）。

```
选文件 → POST /admin/agent-matrix/files/upload → { rel_path, kind }
      → chat/stream 带 attachments:[{rel_path,name}]
      → 气泡里显示文件条，点开走 GET /files/raw 预览
```

预览按类型分发：`md`/纯文本本地渲染、`html` 走 sandbox iframe（**不带 allow-same-origin**）、`pdf` 内嵌（服务端支持 Range，iOS 才能翻页）、图片直显、其余给下载。

> 坑：`fileInput.value = ''` 会**就地清空** `FileList`。先取引用再清空，拿到的是空数组。必须先 `Array.from()` 复制再清空。

## 十一、语音输入：本地小模型

`vosk-browser` + 43MB 中文小模型，在浏览器里本地推理，**不联网、不调大模型**，只当输入法用。引擎与模型由服务端 `/m/asr/info` 告知；`ready=false` 时麦克风按钮不显示。

准备资源（核心仓执行，两个大文件不入库）：

```bash
python tools/prepare_asr_assets.py --from-desktop   # 从桌面仓 dist 拷贝，省流量
python tools/prepare_asr_assets.py                  # 没有则下载
```

> 坑：`vosk-browser@0.0.8` 的 `KaldiRecognizer` **没有 `finalResult()`**。正确用法是 `acceptWaveform(buffer)` → `retrieveFinalResult()` → 监听 `result` 事件。桌面仓 `useSpeech.ts` 用的就是 `finalResult()`，所以那边本地识别一直是坏的（静默回落到服务器 ASR）。

## 十二、产物浏览

桌面端 Agent 生成的文件（研报 md / 表格 xlsx / 幻灯 pptx）登记在 `/api/deliverables`。手机端从菜单「产物」进入列表，点开即预览：

- `md` → `/text` 取正文，本地渲染
- `xlsx` / `pptx` → `/preview/<fmt>` 后端转 PDF：`200` 内嵌、`202` 转换中、`503` 改下载

每轮对话结束后会拉一次列表做差集，有新产物就在回答下面挂「本轮生成 N 个产物」——不去解析模型输出里的链接（格式太杂，解析必然漏）。

> 坑：预览前必须先用 `HEAD` 探状态。直接把 `/preview` 塞进 iframe，遇到 202/503 用户看到的就是一段 JSON。

正文渲染器是手写的（不引第三方库），覆盖标题 / 列表 / 引用 / 分割线 / 代码块 / **GFM 管道表**。判定条件是「表头列数 == 对齐行列数」，否则 `---` 分割线会被当成单列表格。

## 十三、连接五态与离线

连不上和没网是两件事，混成一个 `offline` 会把用户引到错误的操作上，所以状态机有五个态（`src/conn.js`）：`connecting` → `direct` / `relay` / `degraded` / `offline`。

- 状态的唯一出口是 `runtime.conn`，界面、发送键、诊断卡全部订阅它，不各自维护 boolean；
- **同源部署**（PWA 由桌面端自己托管，绑定里没有单独地址）也会探 `/m/instance`，不能因为候选为空就判定不可达；
- `degraded`（可达但慢）**允许发送**，只有 `offline` 才禁；
- 断连时首屏读 `overview.js` 落的快照，并标「离线快照 · N 分钟前」，恢复后自动续上；
- Service Worker **不缓存** `/m/instance`、`/m/api/`、`/m/mail/`：缓存优先会让断网时探针命中旧 200，界面继续显示「已连桌面端」——这比报错更糟。

## 十四、明暗主题

`src/theme.js` 三档：跟随系统 / 浅色 / 深色，选择存本地，`<head>` 里的内联脚本在首帧前写 `data-theme`，避免刷新时先白后黑。

`app.css` 顶部两套令牌，深色值写两遍（media query 一版给无 JS 首帧，`[data-theme="dark"]` 一版给手动态），改一处要同步另一处。

> 坑：品牌配置里的 `background_color` 是 PWA 启动图底色，很多品牌给的是深色（如 `#060D1A`）。不能直接把它赋给 `--bg`——浅色主题会变成深底 + 深字，整页读不了。现在只取 7% 混进白底（`--bg-light`），保留色相又不丢对比度。

## 十五、Android 壳与命名规范

`android/` 是 WebView 壳（`build.py` 单脚本构建，无 gradle）：品牌首屏 `home_url` 替换进 `MainActivity.java`，摄像头/麦克风权限、扫码、ASR 资源拦截（`/m/asr/*` 走壳内 assets）都在壳层完成。页面本身仍由桌面端/服务器的 `/m/` 下发，壳只管加载。

**命名铁律（2026-11-25 用户裁决）**：文件/目录/标识符里出现品牌名，**只允许出现在真正品牌专属的产物上**；中性、跨品牌复用的东西必须用中性的、开发者一看就懂的名称。

| 东西 | 能否带品牌名 | 示例 |
| --- | --- | --- |
| 品牌目录 `brands/<id>` | ✅（内容就是该品牌的） | `brands/tarka/` |
| 品牌变体目录 | ✅ 品牌名 + 中性用途后缀 | `brands/tarka.lan-test/`（LAN 直连测试通道） |
| 包名 / keystore | ✅（按包名即按品牌） | `cn.tarka.agent`、`android/keys/<package>.keystore` |
| 品牌 APK 产物 | ✅ | `android/dist/tarka-1.0.0-lan-test.apk` |
| 跨品牌代码/脚本/资源 | ❌ 必须中性 | `build.py`、`MainActivity.java`、`src/`、`android/keys/` |

品牌变体目录命名格式：`brands/<品牌id>.<用途>`（用途用中性的英文短词：`lan-test` / `beta` / `store`…）。禁止出现「品牌名 + 模糊词」的组合（如 `-local`、`-new`、`-final`）。

## 十六、研判任务（分析页）与设置子页

分析页**不占底部 Tab**（保持 5 格）：从首页研判卡右上角「全部研判」进入，底栏仍高亮首页。

- 发起走 `POST /m/api/analysis/jobs {symbol, mode}`，`mode = analyze|discuss|research`；从 mode 到队列 scope 的映射在后端 `mobile_service.submit_analysis_job`，壳层不复制一份。
- 幂等由后端负责：同日同标的同 mode 已有成功任务就直接复用，前端不做判重、不做防抖。
- 失败原因**原样显示**（例如 `Missing credentials: no LLM provider`）。
- BFF 缺失（404/501）显示「这台桌面端还没提供分析接口」，不伪装成「没有任务」。
- 自选页的搜索与「全部/看多/中性/看空」直接绑七档（±10 / ±30 / ±60），计数按搜索后的集合算。

设置中心只补了本机真能做的两页：

| 页 | 内容 | 边界 |
|---|---|---|
| 存储与缓存 | 会话历史、离线快照、本地偏好 | 只清可重建数据；配对凭据与私钥只在主动解绑时删除 |
| 关于与诊断 | 版本、实例、连接态、聚合接口、复制诊断 | 复制内容不含令牌；非安全上下文（局域网 http）回退 `execCommand` |

**没做**：账户资料、订阅与权益、登录设备、通知开关、应用锁——依赖云端账户（P0b）与推送通道，桌面端目前不提供接口。

## 十七、版本口径与已知差异

| 位置 | 值 | 说明 |
|---|---|---|
| `package.json` `version` | `0.4.0` | 包版本，随代码仓 |
| `src/app.js` `APP_VERSION` | `1.0.0` | 界面「关于与诊断」显示的版本，2026-12-16 起与桌面 1.0.0 基线对齐 |
| `brands/tarka/brand.json` | `version_name 1.0.0` / `version_code 4` | Android 安装包版本，与 PWA 独立；应用名已统一为「塔卡智能」 |

> 已知口径差异：`package.json`（0.4.0）与界面显示（1.0.0）不一致，属 12-16 对齐提交后遗留；是否把 `package.json` 一并抬到 `1.0.0` 待用户确认。技术白皮书 §14.2 已登记。

## 十八、文档

- [README.md](README.md) — 本文件英文版
- `docs/` — 移动端总体规划与工单（`tarka-mobile-master-plan-v1.5.md` 等）
- 桌面端文档（用户手册、技术白皮书）：`verorun-workplace/docs/README.md`
- 官网与商业闭环：`VeroRun/docs/tarka-site-and-commerce.md`

## 许可证

专有软件。© 徐州易开网络科技有限公司。保留所有权利。