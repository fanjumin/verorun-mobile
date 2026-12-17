# verorun-mobile

English | [简体中文](README_CN.md)

The mobile front end (PWA) for VeroRun. Open `https://<core-domain>/m/` in a mobile browser and use it — “Add to Home Screen” works, no app store, no app review, and updates ship without a release. An optional **Android WebView shell** (`android/`) wraps the same PWA for offline speech and LAN direct connections.

This repo holds **UI only**: chat, agents, knowledge base and login all come from the kernel repo (`VeroRun`). The two are coupled by three contracts:

| Contract | Direction | Purpose |
|---|---|---|
| `GET /m/brand` | this repo ← kernel | brand name / description / icons / theme color |
| `GET /m/instance` | this repo ← kernel | connectivity probe + main agent display name (`agent_name`; falls back to a neutral "assistant" when absent) |
| `POST /admin/agent-matrix/chat/stream` | this repo → kernel | SSE streaming chat (with `sso_token` cookie) |

| Item | Value |
|---|---|
| PWA `package.json` version | `0.4.0` |
| UI `APP_VERSION` display | `1.0.0` (aligned with the desktop 1.0.0 baseline) |
| Android brand `tarka` | `version_name 1.0.0`, `version_code 4`, app name 「塔卡智能」, package `cn.tarka.agent` |
| Kernel baseline | `VeroRun` `0.71.1` |
| Docs hub | [docs/](docs/) · desktop docs: `verorun-workplace/docs/README.md` |

---

## 1. Why a separate repository

The kernel is Python, the desktop is an Electron shell, and mobile is pure static assets. Their release cadences are totally different — changing one pixel on mobile should not drag Python dependencies along. With separate repos:

- this repo owns `src/` and the build; `npm run sync` copies the output into the kernel's `admin/static/mobile/`;
- the kernel's `admin/routes/mobile.py` only reads that one directory and **does not depend on this repo**;
- the kernel's `.gitignore` ignores `admin/static/mobile/`, so build output never pollutes its history.

## 2. Layout

```
src/
  index.html          structure; all visible copy is empty and injected by JS
  app.css             styles; two token sets (light/dark), only consumes CSS variables
  app.js              logic: brand fetch / i18n / SSE streaming / local sessions
  theme.js            light/dark/system theme, first frame never flashes
  conn.js             five connection states (connecting/direct/relay/degraded/offline)
  overview.js         home aggregation /m/api/overview with TTL cache + offline snapshot
  sw.js               Service Worker; caches only the static shell under /m/, never APIs
  core/storage.js     local persistence helpers
  i18n/
    zh-CN.json        Chinese copy
    en-US.json        English copy (keys must match zh-CN one-to-one)
scripts/
  sync.mjs            copy into kernel admin/static/mobile/
  preview.mjs         local preview (zero dependencies, fake SSE replay)
  check-i18n.mjs      i18n gate: key parity / placeholders / terminology / references
android/              WebView shell (build.py, no Gradle) + brands/<id>/brand.json
brands/tarka/         Tarka brand package (app name, package, version, theme, icons, splash)
docs/                 planning / work-order docs
```

There is no `node_modules` and no build step — `src/` **is** the artifact. One less toolchain, one less “works locally, white screen online”.

## 3. Commands

```bash
node scripts/preview.mjs          # http://127.0.0.1:8788/m/  (no kernel needed)
node scripts/sync.mjs             # sync into ../VeroRun/admin/static/mobile/
node scripts/sync.mjs --target D:/Sites/VeroRun
npm run check                     # syntax check
npm run check:i18n                # i18n gate (must pass before commit)
npm test                          # check + check:i18n
python android/build.py --brand brands/tarka   # build the Android brand APK
```

Preview flags: `--port 9000`, `--profile <brand>`, `--no-bff` (simulate an older desktop: `/m/api/overview` returns 404), `--require-bind` (login probe returns 401, to verify the pairing page). `VERORUN_CORE=<kernel path>` picks which brand config to read.

The preview server reads the **real** `static/brand/<profile>/brand.json` and `i18n/*.yml` from the kernel repo, so brand changes are visible immediately; chat is a fake SSE replay used only to verify streaming and layout.

## 4. Zero hard-coding: three hard rules

### 4.1 Brand is never hard-coded

No instance brand name appears in any page. Name, description, icons and theme color all come from `GET /m/brand`:

```
system_config.brand_profile = <profile>
        ↓
static/brand/<profile>/brand.json   ← icon filenames, theme color, i18n keys
        ↓
i18n/zh-CN.yml: brand.<profile>.name = <brand name>
        ↓
GET /m/brand  →  { name, description, theme_color, icons }
        ↓
app.js injects document.title / meta / CSS variables
```

Switching brand = create `static/brand/<id>/` in the kernel + add 3 i18n keys + change one `system_config` row. **No code change in this repo.** See `VeroRun/static/brand/README.md`.

The `<title>`, `<meta name="theme-color">` and icon `<link>` in `index.html` are empty on purpose — hard-coding any one of them breaks “one repo serves many brands”.

### 4.2 Copy goes through i18n

No copy appears in `.js`; `src/i18n/*.json` is the only source. Missing keys fall back to English, then to the key itself — better to show `empty.title` than a blank that looks like “the page is broken”.

- Chinese/English keys must match one-to-one (`npm run check:i18n` enforces it);
- language is switched in “Me → Language”, takes effect immediately and is remembered; `?lang=en` is preview-only;
- **never concatenate sentences from multiple keys**: Chinese needs no spaces, English does. Use the `\s` marker for phrase-level differences (see `home.unreadBoth` in `en-US.json`);
- English plurals get their own key (`1 new artifact` / `2 new artifacts`), never append `s` in JS.

### 4.3 Manifest is generated by the server

`/m/manifest.webmanifest` is a dynamic route, not a static file — a static manifest would pin `name` and `theme_color` to disk, exactly the hard-coding we want to eliminate.

## 5. SSE protocol (read before changing)

`POST /admin/agent-matrix/chat/stream` sends three frame shapes; **the body frame is a JSON string, not an object**:

```
data: {"type":"run_start","run_id":"abc123"}   ← first event; cancellation relies on it
data: {"role":"assistant"}                     ← marker frame, ignore
data: "text chunk"                             ← note: JSON string
data: {"type":"cancelled"}
data: [DONE]
```

`handleFrame()` must check `typeof parsed === 'string'` first, otherwise body chunks are dropped as objects and the UI spins forever with no text.

The stop button does two things: `POST /agent/cancel {run_id}` first (so the backend actually stops and burns no more tokens), then `abort()`. Aborting the stream alone leaves the server finishing the run.

## 6. Where sessions live

On **this phone** (`localStorage`). `/chat/stream` is stateless; the client sends `history` with each request, so:

- changing phones means a new session — nothing leaks across;
- clearing browser data loses context, which is intuitive;
- an empty assistant reply is not persisted, keeping empty assistant turns out of context.

## 7. PWA notes

1. **The page URL must be `/m/` (trailing slash)**. Service Worker scope `/m/` does not cover `/m` itself; staying on `/m` means “SW installed but offline is still blank” with no error. The kernel 302s to fix this.
2. **Bump `CACHE` in `src/sw.js` after changing static assets**, otherwise installed PWAs keep reading old cache.
3. **No SW on LAN http**: non-secure contexts do not register Service Worker; the page works but loses offline and add-to-home-screen, with a top notice explaining why. For the full experience use the kernel's `tools/lan_gateway.py` (self-signed CA + reverse proxy); install the CA once on the phone — see kernel `docs/mobile-lan-https.md`.
4. `/admin/**` is never cached.
5. Brand icons live under `/static/brand/` (outside the SW scope), so `sw.js` preheats them at install from `/m/brand` and passes that prefix through in fetch. Miss either half and the header icon breaks offline.

## 8. Login

When not logged in, fail loudly: show the login gate and redirect to `/admin/login?redirect=%2Fm%2F`; on success return to `/m/`. The credential is the kernel's `sso_token` cookie (HttpOnly, 7 days).

## 9. Relationship with WeChat channels

Complementary, not a replacement: WeChat ClawBot is the zero-install entry but platform-limited (10 proactive pushes per user per 24h, brand copy uncontrollable); this PWA has its own brand, no quota, an offline shell and push later. Both share the same kernel and the same agent.

## 10. Attachments: upload is delivery

The phone does **not** parse files. Uploaded files land in the desktop workspace `outputs/inbox/`; the message only carries a `rel_path`, and the desktop agent processes it with local tools.

```
pick file → POST /admin/agent-matrix/files/upload → { rel_path, kind }
         → chat/stream with attachments:[{rel_path,name}]
         → bubble shows a file chip; preview via GET /files/raw
```

Preview by type: `md`/plain text rendered locally, `html` in a sandboxed iframe (**without allow-same-origin**), `pdf` embedded (server supports Range so iOS can page), images inline, others download.

> Pitfall: `fileInput.value = ''` clears the `FileList` in place. Copy with `Array.from()` first, then clear.

## 11. Voice input: local small model

`vosk-browser` + a 43MB Chinese model running locally in the browser — no network, no LLM, input method only. The kernel's `/m/asr/info` tells whether the engine and model are ready (`ready=false` hides the mic button).

Prepare assets (in the kernel repo; the two large files are not committed):

```bash
python tools/prepare_asr_assets.py --from-desktop   # copy from desktop dist, saves bandwidth
python tools/prepare_asr_assets.py                  # download otherwise
```

> Pitfall: `vosk-browser@0.0.8`'s `KaldiRecognizer` has no `finalResult()`; use `acceptWaveform(buffer)` → `retrieveFinalResult()` → listen for the `result` event.

## 12. Artifacts

Files generated by the desktop agent (research md / xlsx / pptx) are registered at `/api/deliverables`. Enter from Menu → “Artifacts”, tap to preview: `md` via `/text` rendered locally; `xlsx`/`pptx` converted to PDF by `/preview/<fmt>` (`200` embed, `202` converting, `503` download instead).

After each turn the list is fetched and diffed; new artifacts add a “N artifacts generated this turn” chip under the reply — never by parsing links out of model output.

> Pitfall: probe with `HEAD` before embedding `/preview`; otherwise a 202/503 JSON body shows up in the iframe.

The body renderer is hand-written (no third-party libs): headings, lists, quotes, rules, code blocks and **GFM pipe tables**. Tables require “header column count == separator column count”, otherwise `---` rules get misread as single-column tables.

## 13. Five connection states and offline

“Cannot reach the desktop” and “no network” are different problems; merging them into one `offline` sends users to the wrong action. The state machine (`src/conn.js`) has five states: `connecting` → `direct` / `relay` / `degraded` / `offline`.

- the single source is `runtime.conn`; UI, send button and diagnostics all subscribe to it;
- **same-origin deployment** (PWA hosted by the desktop itself) still probes `/m/instance` — an empty candidate list must not mean unreachable;
- `degraded` (reachable but slow) **allows sending**; only `offline` blocks it;
- when disconnected, home reads the snapshot saved by `overview.js` and labels it “offline snapshot · N min ago”; resumes on recovery;
- the Service Worker **never caches** `/m/instance`, `/m/api/`, `/m/mail/` — cache-first would make the probe hit a stale 200 and show “connected to desktop” while offline.

## 14. Light/dark theme

`src/theme.js` has three modes (system / light / dark), stored locally; an inline script in `<head>` sets `data-theme` before first paint.

`app.css` has two token sets at the top; the dark values are written twice (a media query for the no-JS first frame and `[data-theme="dark"]` for manual switching) — change one, sync the other.

> Pitfall: a brand's PWA `background_color` is the splash color and is often dark (e.g. `#060D1A`); never assign it to `--bg` directly or the light theme becomes dark-on-dark. It is mixed at 7% into white (`--bg-light`).

## 15. Android shell and naming rules

`android/` is a WebView shell (`build.py` single script, no Gradle): brand `home_url` is injected into `MainActivity.java`; camera/mic permissions, scanning and ASR asset interception (`/m/asr/*` from the shell assets) are done in the shell. Pages still come from the desktop/server `/m/`.

**Naming rule (user decision 2026-11-25)**: brand names may appear only in genuinely brand-specific artifacts; neutral, cross-brand things must use neutral, self-explanatory names.

| Thing | Brand name allowed | Example |
|---|---|---|
| Brand directory `brands/<id>` | ✅ | `brands/tarka/` |
| Brand variant directory | ✅ brand id + neutral purpose suffix | `brands/tarka.lan-test/` |
| Package / keystore | ✅ | `cn.tarka.agent`, `android/keys/<package>.keystore` |
| Brand APK output | ✅ | `android/dist/tarka-1.0.0-lan-test.apk` |
| Cross-brand code/scripts/assets | ❌ neutral | `build.py`, `MainActivity.java`, `src/`, `android/keys/` |

Variant directory format: `brands/<brand-id>.<purpose>` with neutral English purpose words (`lan-test` / `beta` / `store`…). “Brand + vague word” combinations (`-local`, `-new`, `-final`) are forbidden.

## 16. Analysis jobs (Analysis page) and settings sub-pages

The Analysis page **does not occupy a bottom tab** (keep 5 tabs): enter via “All analyses” at the top-right of the home analysis card; the bottom bar stays on Home.

- Submit via `POST /m/api/analysis/jobs {symbol, mode}`, `mode = analyze|discuss|research`; the mode → queue scope mapping lives in the backend `mobile_service.submit_analysis_job` — the shell does not replicate it.
- Idempotency is backend-side: an existing successful job for the same day/symbol/mode is reused; no dedupe or debounce in the front end.
- Failure reasons are shown **verbatim** (e.g. `Missing credentials: no LLM provider`).
- Missing BFF (404/501) shows “this desktop does not yet provide the analysis API” — never disguised as “no jobs”.
- Watchlist search and the “All/Bullish/Neutral/Bearish” filter bind directly to the seven tiers (±10 / ±30 / ±60); counts are computed on the filtered set.

Settings only adds two pages the phone can actually do:

| Page | Content | Boundary |
|---|---|---|
| Storage & cache | session history, offline snapshot, local preferences | clears rebuildable data only; pairing credentials / private key deleted only on explicit unpair |
| About & diagnostics | version, instance, connection state, aggregation API, copy diagnostics | copied text contains no tokens; falls back to `execCommand` in non-secure contexts |

**Not done**: account profile, subscription & entitlements, logged-in devices, notification toggles, app lock — they depend on cloud accounts (P0b) and push channels the desktop does not provide yet; a fake switch is worse than none.

## Documentation

- [README_CN.md](README_CN.md) — this document in Chinese
- `docs/` — mobile master plan and work orders
- Desktop docs (user manual, technical whitepaper): `verorun-workplace/docs/README.md`
- Website & commercial loop: `VeroRun/docs/tarka-site-and-commerce.md`

## License

Proprietary. © 徐州易开网络科技有限公司. All rights reserved.