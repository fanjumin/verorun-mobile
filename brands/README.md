# 品牌包（brands/）

一个品牌包 = 一套「原生壳的外观与身份」。构建 APK 时用 `--brand <目录>` 指定，
**壳的源码不动**：包名、应用名、图标、启动画面、状态栏配色、目标地址全部来自这里。

```
brands/
├─ README.md              本文件：规范与约束
├─ _example/brand.json    骨架（无任何实例指纹，可安全入库）
└─ <brand-id>/             实例品牌包（不入库，见「仓库边界」）
   ├─ brand.json
   ├─ icon/
   │  ├─ legacy-1024.png          启动器图标（含背景，会被系统裁形）
   │  └─ foreground-1024.png      自适应图标前景（透明底，构建时自动留安全区）
   ├─ splash/
   │  ├─ symbol-1024.png          启动画面居中图形（透明底）
   │  └─ wordmark-900.png         可选，横版字标
   └─ source/*.svg                SVG 母版，换尺寸时重出用
```

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✓ | 品牌标识，与目录名一致 |
| `app_name` | ✓ | 桌面图标下的名称 |
| `package` | ✓ | Android 包名。**换品牌必须换包名**，否则同机装不上第二个 |
| `version_name` / `version_code` | | 缺省 `1.0.0` / `1`。`version_code` 每次发版必须递增 |
| `home_url` | ✓ | 壳加载的地址，通常 `https://<域名>/m/` |
| `home_host` | ✓ | 域内跳转留在壳内、外链交给系统浏览器 |
| `theme.*` | ✓ | 色板。`background` 同时用作 WebView 底色（防白闪） |
| `icon.legacy` | ✓ | 含背景的方形图标，构建时按密度缩放 |
| `icon.foreground` | | 自适应图标前景（透明底）。缺省则只用 legacy |
| `icon.background` | | 自适应图标背景色 |
| `splash.symbol` | ✓ | 启动画面居中图形，构建时缩到画面宽度的 34% |
| `notice.*` | | 壳内错误页文案（未部署 / 连不上 / 重试按钮） |
| `allow_cleartext` | | 是否允许明文 http，默认 `true`。回家走局域网直连是 `http://192.168.x.x:8081`，禁掉会让「局域网优先」在 App 内失效；只有纯公网 https 部署才建议置 `false` |
| `webview_debug` | | 是否开 WebView 远程调试（CDP），默认 `false`。**生产包必须 false** —— 开了等于允许 adb 注入任意 JS。只在联调、自动化测试时置 `true` |

## 约束

1. **图片只放 PNG（RGBA8）或 SVG 母版**。构建脚本用纯标准库解码，不引 Pillow。
2. **图标不要自己画圆角**：Android 8+ 用自适应图标遮罩，自己画圆角会被二次裁切。
   提供透明底 `foreground` 即可，安全区由构建脚本留。
3. **启动画面不要放文字**：不同 DPI 下文字会糊，放图形标，名称交给系统启动器。
4. **`home_host` 必须与 `home_url` 同域**，否则域内跳转会被当成外链踢到浏览器。
5. 换品牌不改源码。若某品牌需要改壳的行为，说明这事该做成通用能力，而不是品牌特例。

## 仓库边界

实例品牌包（含域名、包名、logo）**属于实例内容，不入库**。
`brands/` 下除 `README.md`、`brands.schema.json`、`_example/` 外均被 `.gitignore` 忽略。
新建品牌：`cp -r brands/_example brands/<你的id>`，改 `brand.json`，放图，构建。

## 构建

```bash
python android/build.py --brand brands/<brand-id>
```

产物落在 `android/dist/`。首次构建需要一个 keystore；同一品牌的后续版本必须复用同一个
keystore，否则 Android 不允许覆盖安装（会报「应用未安装」）。
