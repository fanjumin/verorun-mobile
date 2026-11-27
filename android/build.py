"""构建 Android 壳（per-brand）：aapt2 → javac → d8 → zipalign → apksigner。

不依赖 Gradle / Maven / 网络，也不用 Pillow：PNG 解码/缩放是纯标准库实现。
所有品牌差异（包名、应用名、图标、启动画面、主题色、目标地址、错误页文案）
都来自 brands/<id>/brand.json，源码不动。

用法:
    python android/build.py --brand brands/<brand-id>
    python android/build.py --brand brands/<brand-id> --version-code 2 --out dist/x.apk

环境变量（可选）:
    JAVA_HOME / ANDROID_SDK_ROOT / ANDROID_HOME / VR_KEYSTORE_PASS
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import zlib

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)

JAVA_HOME = os.environ.get('JAVA_HOME') or r'D:\AndroidDev\jdk-17'
SDK = (os.environ.get('ANDROID_SDK_ROOT') or os.environ.get('ANDROID_HOME')
       or r'D:\AndroidDev\sdk')


def detect_build_tools():
    """取 SDK 下安装的最高版本 build-tools（含 aapt2 即算可用）。"""
    base = os.path.join(SDK, 'build-tools')
    if not os.path.isdir(base):
        die(f'找不到 build-tools 目录：{base}\n  → 设 ANDROID_SDK_ROOT 指向 Android SDK')
    for v in sorted(os.listdir(base), reverse=True):
        p = os.path.join(base, v)
        if os.path.exists(os.path.join(p, 'aapt2.exe')):
            return p
    die(f'build-tools 下没有任何可用版本：{base}')


def detect_platform():
    """取 SDK 下安装的最高 android-N platform（含 android.jar 即算可用）。"""
    base = os.path.join(SDK, 'platforms')
    if not os.path.isdir(base):
        die(f'找不到 platforms 目录：{base}\n  → 需要至少一个 android-N platform')
    best, best_n = None, -1
    for d in os.listdir(base):
        m = re.fullmatch(r'android-(\d+)', d)
        if m and os.path.exists(os.path.join(base, d, 'android.jar')):
            n = int(m.group(1))
            if n > best_n:
                best, best_n = os.path.join(base, d, 'android.jar'), n
    if best is None:
        die(f'platforms 下没有任何含 android.jar 的版本：{base}')
    return best


BT = detect_build_tools()
PLATFORM = detect_platform()
CACHE = os.path.join(ROOT, '.cache')

MIN_SDK = 24
TARGET_SDK = 34

# 各密度倍数
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
LEGACY_DP = 48          # 启动器图标
FOREGROUND_DP = 108     # 自适应图标画布
FOREGROUND_SAFE = 72    # 内容安全区直径（108 的 2/3）
SPLASH_DP = 96          # 启动画面图形

REQUIRED = ('id', 'app_name', 'package', 'home_url', 'home_host')


def log(m):
    print(f'[build] {m}', flush=True)


def die(m):
    raise SystemExit(f'[build] 失败：{m}')


def run(cmd, **kw):
    log(' '.join(cmd) if isinstance(cmd, list) else cmd)
    r = subprocess.run(cmd, capture_output=True, text=True,
                       encoding='utf-8', errors='replace', **kw)
    if r.returncode != 0:
        sys.stderr.write(r.stdout or '')
        sys.stderr.write(r.stderr or '')
        die(f'命令返回 {r.returncode}')
    return r


# ============================================================ PNG 读写
def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def read_png(path):
    """解码 PNG → (w, h, RGBA)。支持 8bit 灰度/RGB/调色板/RGBA，非隔行。"""
    data = open(path, 'rb').read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        die(f'不是 PNG：{path}')
    pos = 8
    idat = bytearray()
    plte = trns = None
    w = h = depth = ctype = interlace = 0
    while pos < len(data):
        ln = struct.unpack('>I', data[pos:pos + 4])[0]
        tag = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if tag == b'IHDR':
            w, h, depth, ctype, _c, _f, interlace = struct.unpack('>IIBBBBB', body)
        elif tag == b'PLTE':
            plte = body
        elif tag == b'tRNS':
            trns = body
        elif tag == b'IDAT':
            idat += body
        elif tag == b'IEND':
            break
    if depth != 8:
        die(f'只支持 8bit PNG（{path} 是 {depth}bit）')
    if interlace:
        die(f'不支持隔行 PNG（{path}）')
    if ctype not in (0, 2, 3, 4, 6):
        die(f'不支持的 PNG 色彩类型 {ctype}（{path}）')

    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = ch
    stride = w * bpp
    raw = zlib.decompress(bytes(idat))
    out = bytearray(h * stride)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        f = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif f == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(a, b, c)) & 0xFF
        elif f != 0:
            die(f'PNG 滤波类型 {f} 非法（{path} 第 {y} 行）')
        out[y * stride:(y + 1) * stride] = line
        prev = line

    if ctype == 6:
        return w, h, bytes(out)

    rgba = bytearray(w * h * 4)
    if ctype == 2:
        for i in range(w * h):
            rgba[i * 4:i * 4 + 3] = out[i * 3:i * 3 + 3]
            rgba[i * 4 + 3] = 255
    elif ctype == 0:
        for i in range(w * h):
            v = out[i]
            rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v
            rgba[i * 4 + 3] = 255
    elif ctype == 4:
        for i in range(w * h):
            v = out[i * 2]
            rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v
            rgba[i * 4 + 3] = out[i * 2 + 1]
    elif ctype == 3:
        if plte is None:
            die(f'调色板 PNG 缺少 PLTE（{path}）')
        for i in range(w * h):
            idx = out[i] * 3
            rgba[i * 4:i * 4 + 3] = plte[idx:idx + 3]
            rgba[i * 4 + 3] = trns[i] if trns and i < len(trns) else 255
    return w, h, bytes(rgba)


def write_png(path, size, rgba):
    """写 RGBA PNG。全不透明时省掉 alpha 通道；逐行比对 None/Sub 滤波取更小的。"""
    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF))

    body = rgba
    ch = 6
    stride = size * 4
    opaque = True
    for i in range(3, len(body), 4):
        if body[i] != 255:
            opaque = False
            break
    if opaque:
        ch = 2
        stride = size * 3
        buf = bytearray(stride * size)
        for i in range(size * size):
            buf[i * 3:i * 3 + 3] = body[i * 4:i * 4 + 3]
        body = bytes(buf)

    bpp = ch
    f0 = bytearray()
    f1 = bytearray()
    for y in range(size):
        line = body[y * stride:(y + 1) * stride]
        f0.append(0)
        f0 += line
        f1.append(1)
        sub = bytearray(line)
        for i in range(stride - 1, bpp - 1, -1):
            sub[i] = (sub[i] - sub[i - bpp]) & 0xFF
        f1 += sub

    z0 = zlib.compress(bytes(f0), 9)
    z1 = zlib.compress(bytes(f1), 9)
    comp = z1 if len(z1) < len(z0) else z0

    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, ch, 0, 0, 0))
           + chunk(b'IDAT', comp)
           + chunk(b'IEND', b''))
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with open(path, 'wb') as f:
        f.write(png)


# ============================================================ 缩放 / 合成
def resize_box(sw, sh, src, dw, dh):
    """盒式平均降采样。alpha 预乘后平均，避免透明边缘发黑。"""
    out = bytearray(dw * dh * 4)
    xs = []
    for dx in range(dw):
        x0 = dx * sw // dw
        xs.append((x0, max(x0 + 1, (dx + 1) * sw // dw)))
    for dy in range(dh):
        y0 = dy * sh // dh
        y1 = max(y0 + 1, (dy + 1) * sh // dh)
        o = dy * dw * 4
        for dx in range(dw):
            x0, x1 = xs[dx]
            sa = sr = sg = sb = 0
            n = 0
            for sy in range(y0, y1):
                base = (sy * sw + x0) * 4
                for sx in range(x1 - x0):
                    i = base + sx * 4
                    a = src[i + 3]
                    if a:
                        sa += a
                        sr += src[i] * a
                        sg += src[i + 1] * a
                        sb += src[i + 2] * a
                    n += 1
            j = o + dx * 4
            if sa:
                out[j] = sr // sa
                out[j + 1] = sg // sa
                out[j + 2] = sb // sa
                out[j + 3] = sa // n
            else:
                out[j + 3] = 0
    return bytes(out)


def _load_scaled(path, target_max=512):
    """读 PNG 并先降到 ≤ target_max。结果按源文件指纹缓存。"""
    st = os.stat(path)
    key = hashlib.sha1(
        f'{os.path.abspath(path)}|{st.st_mtime_ns}|{st.st_size}|{target_max}'
        .encode()).hexdigest()[:16]
    cached = os.path.join(CACHE, f'{key}.rgba')
    meta = os.path.join(CACHE, f'{key}.json')
    if os.path.exists(cached) and os.path.exists(meta):
        m = json.load(open(meta, encoding='utf-8'))
        return m['w'], m['h'], open(cached, 'rb').read()

    w, h, rgba = read_png(path)
    if max(w, h) > target_max:
        k = target_max / max(w, h)
        nw, nh = max(1, round(w * k)), max(1, round(h * k))
        rgba = resize_box(w, h, rgba, nw, nh)
        w, h = nw, nh
    os.makedirs(CACHE, exist_ok=True)
    open(cached, 'wb').write(rgba)
    json.dump({'w': w, 'h': h, 'from': path}, open(meta, 'w', encoding='utf-8'))
    return w, h, rgba


def fit_center(sprite, sw, sh, canvas, scale):
    """sprite 等比缩到 canvas*scale，居中贴到 canvas 透明画布。"""
    inner = max(1, round(canvas * scale))
    k = inner / max(sw, sh)
    tw, th = max(1, round(sw * k)), max(1, round(sh * k))
    small = resize_box(sw, sh, sprite, tw, th)
    out = bytearray(canvas * canvas * 4)
    ox = (canvas - tw) // 2
    oy = (canvas - th) // 2
    for y in range(th):
        dy = oy + y
        if 0 <= dy < canvas:
            row_d = (dy * canvas + ox) * 4
            row_s = y * tw * 4
            out[row_d:row_d + tw * 4] = small[row_s:row_s + tw * 4]
    return bytes(out)


def compose_on(color, sprite, sw, sh, canvas, scale):
    """纯色底 + 居中 sprite（sprite 自带透明）。"""
    r = int(color[1:3], 16)
    g = int(color[3:5], 16)
    b = int(color[5:7], 16)
    out = bytearray(bytes((r, g, b, 255)) * (canvas * canvas))
    inner = max(1, round(canvas * scale))
    k = inner / max(sw, sh)
    tw, th = max(1, round(sw * k)), max(1, round(sh * k))
    small = resize_box(sw, sh, sprite, tw, th)
    ox = (canvas - tw) // 2
    oy = (canvas - th) // 2
    for y in range(th):
        dy = oy + y
        if not (0 <= dy < canvas):
            continue
        for x in range(tw):
            dx = ox + x
            if not (0 <= dx < canvas):
                continue
            si = (y * tw + x) * 4
            a = small[si + 3]
            if not a:
                continue
            di = (dy * canvas + dx) * 4
            if a == 255:
                out[di] = small[si]
                out[di + 1] = small[si + 1]
                out[di + 2] = small[si + 2]
            else:
                ia = 255 - a
                out[di] = (small[si] * a + out[di] * ia) // 255
                out[di + 1] = (small[si + 1] * a + out[di + 1] * ia) // 255
                out[di + 2] = (small[si + 2] * a + out[di + 2] * ia) // 255
    return bytes(out)


# ============================================================ 品牌
def load_brand(path):
    p = os.path.join(path, 'brand.json') if os.path.isdir(path) else path
    if not os.path.exists(p):
        die(f'找不到品牌配置：{p}')
    brand = json.load(open(p, encoding='utf-8'))
    miss = [k for k in REQUIRED if not brand.get(k)]
    if miss:
        die(f'brand.json 缺少必填字段：{", ".join(miss)}')
    brand['_dir'] = os.path.dirname(os.path.abspath(p))

    th = brand.setdefault('theme', {})
    th.setdefault('background', '#101418')
    th.setdefault('on_primary', '#FFFFFF')
    th.setdefault('primary', '#2F6FEB')
    for k in ('status_bar', 'navigation_bar', 'splash_background'):
        if not th.get(k):
            th[k] = th['background']
    for k, v in th.items():
        if k.startswith('#') and len(v) != 7:
            die(f'theme.{k} 不是 #RRGGBB：{v}')
    if not brand['home_url'].startswith(('http://', 'https://')):
        die(f'home_url 必须是 http(s)：{brand["home_url"]}')
    return brand


def asset(brand, rel):
    p = os.path.join(brand['_dir'], rel)
    if not os.path.exists(p):
        die(f'品牌资源缺失：{p}')
    return p


# ============================================================ 资源生成
def gen_res(work, brand):
    res = os.path.join(work, 'res')

    def put(rel, data):
        d = os.path.dirname(os.path.join(res, rel))
        os.makedirs(d, exist_ok=True)
        open(os.path.join(res, rel), 'wb').write(
            data if isinstance(data, bytes) else data.encode('utf-8'))

    th = brand['theme']
    icon = brand.get('icon', {})
    ic_bg = icon.get('background') or th['background']

    # ---- 启动器图标
    legacy_rel = icon.get('legacy')
    if not legacy_rel:
        die('brand.json 未提供 icon.legacy')
    lw, lh, legacy = _load_scaled(asset(brand, legacy_rel), 512)
    log(f'图标源 {legacy_rel}  {lw}x{lh}')
    for dpi, k in DENSITIES.items():
        px = round(LEGACY_DP * k)
        write_png(os.path.join(res, f'mipmap-{dpi}', 'ic_launcher.png'),
                  px, resize_box(lw, lh, legacy, px, px))

    # ---- 自适应图标（Android 8+）
    fg_rel = icon.get('foreground')
    if fg_rel:
        fw, fh, fg = _load_scaled(asset(brand, fg_rel), 512)
        log(f'自适应前景 {fg_rel}  {fw}x{fh}')
        for dpi, k in DENSITIES.items():
            canvas = round(FOREGROUND_DP * k)
            write_png(os.path.join(res, f'mipmap-{dpi}', 'ic_launcher_foreground.png'),
                      canvas,
                      fit_center(fg, fw, fh, canvas, FOREGROUND_SAFE / FOREGROUND_DP))
        head = ('<?xml version="1.0" encoding="utf-8"?>\n'
                '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
                '    <background android:drawable="@color/ic_launcher_background"/>\n'
                '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n')
        put('mipmap-anydpi-v26/ic_launcher.xml', head + '</adaptive-icon>\n')
        # monochrome 需 API 33；单独放，避免旧版本解析不认识
        put('mipmap-anydpi-v33/ic_launcher.xml',
            head + '    <monochrome android:drawable="@mipmap/ic_launcher_foreground"/>\n'
            '</adaptive-icon>\n')
    else:
        log('未提供 icon.foreground → 只出传统图标')

    # ---- 启动画面
    splash_rel = brand.get('splash', {}).get('symbol')
    splash_bg = th['splash_background']
    if splash_rel:
        sw, sh, sym = _load_scaled(asset(brand, splash_rel), 512)
        log(f'启动图形 {splash_rel}  {sw}x{sh}')
        for dpi, k in DENSITIES.items():
            px = round(SPLASH_DP * k)
            write_png(os.path.join(res, f'drawable-{dpi}', 'splash_symbol.png'),
                      px, compose_on(splash_bg, sym, sw, sh, px, 1.0))
    # 旧版本（<31）：用 windowBackground 铺出来
    put('drawable/splash_screen.xml', (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<layer-list xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <item android:drawable="@color/splash_background"/>\n'
        + ('    <item>\n        <bitmap android:gravity="center" '
           'android:src="@drawable/splash_symbol"/>\n    </item>\n'
           if splash_rel else '')
        + '</layer-list>\n'))

    # ---- 颜色 / 主题 / 字符串
    put('values/colors.xml', (
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        f'    <color name="ic_launcher_background">{ic_bg}</color>\n'
        f'    <color name="splash_background">{splash_bg}</color>\n'
        f'    <color name="brand_background">{th["background"]}</color>\n'
        f'    <color name="brand_primary">{th["primary"]}</color>\n'
        f'    <color name="brand_status_bar">{th["status_bar"]}</color>\n'
        f'    <color name="brand_navigation_bar">{th["navigation_bar"]}</color>\n'
        '</resources>\n'))

    style = (
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        '    <style name="AppTheme" parent="@android:style/Theme.DeviceDefault.NoActionBar">\n'
        '        <item name="android:windowBackground">@drawable/splash_screen</item>\n'
        '        <item name="android:statusBarColor">@color/brand_status_bar</item>\n'
        '        <item name="android:navigationBarColor">@color/brand_navigation_bar</item>\n'
        '        <item name="android:windowLightStatusBar">false</item>\n'
        '        <item name="android:colorAccent">@color/brand_primary</item>\n'
        '{extra}'
        '    </style>\n</resources>\n')
    put('values/themes.xml', style.format(extra=''))
    # Android 12+ 系统启动画面接管首帧，用官方属性才和 App 自身配色对齐
    # 没给 splash.symbol 时不能引用 @drawable/splash_symbol：资源不存在会直接
    # 让 aapt2 link 失败（v31 主题在编译期就解析引用），整包都构建不出来。
    put('values-v31/themes.xml', style.format(extra=(
        '        <item name="android:windowSplashScreenBackground">'
        '@color/splash_background</item>\n'
        + ('        <item name="android:windowSplashScreenAnimatedIcon">'
           '@drawable/splash_symbol</item>\n'
           if splash_rel else '')
        + '        <item name="android:windowSplashScreenIconBackgroundColor">'
        '@color/splash_background</item>\n')))

    notice = brand.get('notice', {})
    esc = lambda s: (str(s).replace('&', '&amp;').replace('<', '&lt;')
                     .replace('>', '&gt;'))
    put('values/strings.xml', (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- 由 build.py 依据品牌包生成，勿手改 -->\n<resources>\n'
        f'    <string name="app_name">{esc(brand["app_name"])}</string>\n'
        f'    <string name="notice_offline_title">'
        f'{esc(notice.get("offline_title", "连不上电脑上的桌面端"))}</string>\n'
        f'    <string name="notice_offline_detail">'
        f'{esc(notice.get("offline_detail", "请确认电脑上的程序已经打开，手机与电脑连在同一个 Wi-Fi。"))}</string>\n'
        f'    <string name="notice_connecting_title">'
        f'{esc(notice.get("connecting_title", "正在连接电脑上的桌面端…"))}</string>\n'
        f'    <string name="notice_connecting_detail">'
        f'{esc(notice.get("connecting_detail", "桌面端可能还在启动，一般半分钟内就好，请稍等。"))}</string>\n'
        f'    <string name="notice_still_offline">'
        f'{esc(notice.get("still_offline", "还没连上。请确认电脑上的程序已经打开、手机与电脑连在同一个 Wi-Fi，然后点下面的按钮重试。"))}</string>\n'
        f'    <string name="notice_missing_title">'
        f'{esc(notice.get("missing_title", "移动端还没准备好"))}</string>\n'
        f'    <string name="notice_missing_detail">'
        f'{esc(notice.get("missing_detail", "这台电脑上的移动端页面还没就绪。请在电脑上重新打开一次桌面端，然后再试。"))}</string>\n'
        f'    <string name="notice_retry">{esc(notice.get("retry", "重试"))}</string>\n'
        '</resources>\n'))

    # ---- 网络安全配置（Android 7+ 默认不信任用户安装的 CA）----
    # 局域网测试链路（核心仓 tools/lan_gateway.py 的自签 CA）是「用户证书」，
    # 不加 trust-anchor，壳里的 https://192.168.x.x:8443 依然报不受信任 ——
    # crypto.subtle / 摄像头依旧拿不到（非安全上下文），扫码配对必挂。
    #
    # 两种注入方式（2026-11-25 用户裁决：不许让用户手动装证书）：
    #   pinned_ca：品牌目录下的 CA 公钥证书直接打进 res/raw/ —— 手机零操作。
    #     只打公钥（.crt），CA 私钥永不出桌面端；拿到 APK 也伪造不了证书。
    #   trust_user_ca：信任用户手动安装的 CA（老路径，保留兼容）。
    # 生产壳只连服务器真实 https（系统 CA 即可），两者都无需配置。
    trust_user = bool(brand.get('trust_user_ca', True))
    anchors = '            <certificates src="system" />\n'
    if brand.get('pinned_ca'):
        ca_rel = str(brand['pinned_ca'])
        ca_src = ca_rel if os.path.isabs(ca_rel) else asset(brand, ca_rel)
        if not os.path.isfile(ca_src):
            die(f'pinned_ca 证书不存在：{ca_src}')
        # raw 资源名只能小写字母/数字/下划线
        put('raw/lan_gateway_ca.crt',
            open(ca_src, 'rb').read())
        anchors += '            <certificates src="@raw/lan_gateway_ca" />\n'
    elif trust_user:
        anchors += '            <certificates src="user" />\n'
    put('xml/network_security_config.xml', (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- 由 build.py 依据品牌包生成（pinned_ca=%s, trust_user_ca=%s），勿手改 -->\n'
        '<network-security-config>\n'
        '    <base-config cleartextTrafficPermitted="true">\n'
        '        <trust-anchors>\n'
        f'{anchors}'
        '        </trust-anchors>\n'
        '    </base-config>\n'
        '</network-security-config>\n' % (bool(brand.get('pinned_ca')), trust_user)))

    return lw, lh, legacy


# ============================================================ 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--brand', required=True, help='品牌目录，如 brands/<brand-id>')
    ap.add_argument('--version-code', type=int, default=0)
    ap.add_argument('--version-name', default='')
    ap.add_argument('--out', default='')
    ap.add_argument('--min-sdk', type=int, default=MIN_SDK)
    args = ap.parse_args()

    brand = load_brand(args.brand)
    pkg = brand['package']
    vcode = args.version_code or int(brand.get('version_code') or 1)
    vname = args.version_name or str(brand.get('version_name') or '1.0.0')

    if not os.path.exists(os.path.join(BT, 'aapt2.exe')):
        die(f'build-tools 不可用：{BT}\n  → 设 ANDROID_SDK_ROOT 指向 Android SDK')
    if not os.path.exists(PLATFORM):
        die(f'找不到 android.jar：{PLATFORM}')

    log(f'品牌 {brand["id"]} · {brand["app_name"]} · {pkg} · v{vname}({vcode})')

    work = os.path.join(ROOT, 'build', pkg)
    shutil.rmtree(work, ignore_errors=True)
    for d in ('gen', 'classes', 'dex', 'java'):
        os.makedirs(os.path.join(work, d), exist_ok=True)

    log('生成资源：图标 / 启动画面 / 主题')
    lw, lh, legacy = gen_res(work, brand)

    # 清单：包名、版本、主题
    man = open(os.path.join(ROOT, 'AndroidManifest.xml'), encoding='utf-8').read()
    man = man.replace('package="cn.verorun.mobile"', f'package="{pkg}"')
    man = re.sub(r'android:versionCode="\d+"', f'android:versionCode="{vcode}"', man)
    man = re.sub(r'android:versionName="[^"]*"', f'android:versionName="{vname}"', man)
    man = man.replace('@android:style/Theme.DeviceDefault.Light.NoActionBar', '@style/AppTheme')
    # 明文开关：默认允许（局域网直连必然是 http://192.168.x.x:8081），
    # 只有品牌显式写 allow_cleartext=false 才收紧。
    allow_clear = brand.get('allow_cleartext', True)
    man = re.sub(r'android:usesCleartextTraffic="(?:true|false)"',
                 f'android:usesCleartextTraffic="{str(bool(allow_clear)).lower()}"', man)
    man_path = os.path.join(work, 'AndroidManifest.xml')
    open(man_path, 'w', encoding='utf-8').write(man)

    # 源码：注入地址与品牌色
    src = open(os.path.join(ROOT, 'java', 'cn', 'verorun', 'mobile',
                            'MainActivity.java'), encoding='utf-8').read()
    for name, val in (('HOME_URL', brand['home_url']),
                      ('HOME_HOST', brand['home_host']),
                      ('THEME_BG', brand['theme']['background']),
                      ('THEME_ON', brand['theme']['on_primary']),
                      ('THEME_PRIMARY', brand['theme']['primary']),
                      # 联调开关：默认 false。生产包开它等于允许 adb 注入任意 JS
                      ('WEBVIEW_DEBUG',
                       'true' if brand.get('webview_debug') else 'false'),
                      # ASR 资源内置开关：拦截 /m/asr/ 由壳 assets 直供（见 main 末段打包）
                      ('ASR_BUILTIN',
                       'true' if brand.get('asr', {}).get('builtin') else 'false')):
        src, n = re.subn(rf'(private static final String {name} = ")[^"]*(";)',
                         lambda m: m.group(1) + val + m.group(2), src)
        if n != 1:
            die(f'MainActivity 里没找到可替换的 {name} 常量（应有且仅有一处）')
    src = re.sub(r'^package [\w.]+;', f'package {pkg};', src, count=1, flags=re.M)
    java_dir = os.path.join(work, 'java', *pkg.split('.'))
    os.makedirs(java_dir, exist_ok=True)
    java_path = os.path.join(java_dir, 'MainActivity.java')
    open(java_path, 'w', encoding='utf-8').write(src)

    # 资源编译 + 链接（-o 必须是 .zip：aapt2 按后缀决定产出的是 zip 容器）
    flat = os.path.join(work, 'res.zip')
    run([os.path.join(BT, 'aapt2.exe'), 'compile', '--dir',
         os.path.join(work, 'res'), '-o', flat])
    unsigned = os.path.join(work, 'unsigned.apk')
    run([os.path.join(BT, 'aapt2.exe'), 'link', '-o', unsigned, '-I', PLATFORM,
         '--manifest', man_path, '-R', flat,
         '--java', os.path.join(work, 'gen'),
         '--min-sdk-version', str(args.min_sdk),
         '--target-sdk-version', str(TARGET_SDK),
         '--version-code', str(vcode), '--version-name', vname,
         '--auto-add-overlay'])

    # 编译 Java
    javac = os.path.join(JAVA_HOME, 'bin', 'javac.exe')
    sources = [java_path]
    for base, _, files in os.walk(os.path.join(work, 'gen')):
        for fn in files:
            if fn.endswith('.java'):
                sources.append(os.path.join(base, fn))
    run([javac, '-encoding', 'UTF-8', '-source', '8', '-target', '8',
         '-bootclasspath', PLATFORM, '-classpath', PLATFORM, '-Xlint:-options',
         '-d', os.path.join(work, 'classes')] + sources)

    # dex
    classes = [os.path.join(b, f) for b, _, fs in os.walk(os.path.join(work, 'classes'))
               for f in fs if f.endswith('.class')]
    env = dict(os.environ, JAVA_HOME=JAVA_HOME,
               PATH=os.path.join(JAVA_HOME, 'bin') + os.pathsep + os.environ['PATH'])
    run([os.path.join(BT, 'd8.bat'), '--release', '--lib', PLATFORM,
         '--min-api', str(args.min_sdk), '--output', os.path.join(work, 'dex')]
        + classes, env=env)

    # 组装
    import zipfile
    packed = os.path.join(work, 'packed.apk')
    shutil.copyfile(unsigned, packed)
    with zipfile.ZipFile(packed, 'a', zipfile.ZIP_DEFLATED) as z:
        z.write(os.path.join(work, 'dex', 'classes.dex'), 'classes.dex')

        # ---- ASR 内置资源（brand.json asr.builtin=true 时打进 assets/asr/）
        # 位置约束：必须在 zipalign 之前（zipalign 的 -p 只对 .so 做 page 对齐，
        # assets 无对齐要求）；未配置 builtin 的品牌完全跳过，包体与行为不变。
        if brand.get('asr', {}).get('builtin'):
            asr_src = os.path.join(brand['_dir'], 'asr')
            if not os.path.isdir(asr_src):
                die(f"brand.json 开了 asr.builtin 但缺少品牌资源目录：{asr_src}\n"
                    f"  → 请把 vosk.js 与模型 tar.gz 放入该目录（可从内核 "
                    f"admin/static/asr/ 复制）")
            names = [fn for fn in sorted(os.listdir(asr_src))
                     if not fn.startswith('.') and not fn.endswith('.md')]
            if not names:
                die(f'ASR 资源目录为空：{asr_src}')
            total = 0
            for fn in names:
                p = os.path.join(asr_src, fn)
                if not os.path.isfile(p):
                    die(f'ASR 资源须为普通文件：{p}')
                z.write(p, f'assets/asr/{fn}')
                total += os.path.getsize(p)
            log(f'ASR 内置资源 {len(names)} 个文件，共 {total / 1024 / 1024:.1f} MB'
                f'（{", ".join(names)}）')

    aligned = os.path.join(work, 'aligned.apk')
    run([os.path.join(BT, 'zipalign.exe'), '-f', '-p', '4', packed, aligned])

    # 签名：同一包名必须复用同一 keystore，否则无法覆盖安装
    keys = os.path.join(ROOT, 'keys')
    os.makedirs(keys, exist_ok=True)
    ks = os.path.join(keys, f'{pkg}.keystore')
    store_pass = os.environ.get('VR_KEYSTORE_PASS', 'verorun-shell')
    alias = 'shell'
    if not os.path.exists(ks):
        log(f'首次为该包名生成 keystore：{os.path.basename(ks)}')
        run([os.path.join(JAVA_HOME, 'bin', 'keytool.exe'), '-genkeypair',
             '-keystore', ks, '-alias', alias, '-keyalg', 'RSA', '-keysize', '2048',
             '-validity', '10950', '-storepass', store_pass, '-keypass', store_pass,
             '-dname', 'CN=VeroRun Mobile, OU=Mobile, O=VeroRun, C=CN'], env=env)

    out_dir = os.path.join(ROOT, 'dist')
    os.makedirs(out_dir, exist_ok=True)
    out = args.out or os.path.join(out_dir, f'{brand["id"]}-{vname}.apk')
    run([os.path.join(BT, 'apksigner.bat'), 'sign',
         '--ks', ks, '--ks-key-alias', alias,
         '--ks-pass', f'pass:{store_pass}', '--key-pass', f'pass:{store_pass}',
         '--v1-signing-enabled', 'true', '--v2-signing-enabled', 'true',
         '--out', out, aligned], env=env)
    v = run([os.path.join(BT, 'apksigner.bat'), 'verify', '--print-certs', out], env=env)
    log('签名')
    print('\n'.join(ln for ln in v.stdout.splitlines()
                    if 'Signer' in ln or 'SHA-256' in ln))

    # 顺带出一张 512 图标
    write_png(os.path.join(out_dir, f'{brand["id"]}-icon-512.png'), 512,
              resize_box(lw, lh, legacy, 512, 512))

    log(f'完成 {out} ({os.path.getsize(out) / 1024:.0f} KB)')
    print(out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
