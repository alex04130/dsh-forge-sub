#!/usr/bin/env bash
# 在本机用户目录里准备一个无头 Chromium，给 shot.mjs / proto.mjs 截图用。
#
# 不改系统：浏览器、它缺的共享库、中文字体都放在 $FORGE_SHOTS_HOME（默认 ~/.cache/forge-panel-shots）下，
# 共享库和字体是用 apt-get download 取回 .deb 再解包的，不安装、不需要 root。重复运行只补缺的部分。
set -euo pipefail

HOME_DIR="${FORGE_SHOTS_HOME:-$HOME/.cache/forge-panel-shots}"
mkdir -p "$HOME_DIR/debs" "$HOME_DIR/root" "$HOME_DIR/fontcache"
cd "$HOME_DIR"

if [ ! -d node_modules/playwright-core ]; then
  [ -f package.json ] || printf '{"name":"forge-panel-shots","private":true,"type":"module"}\n' > package.json
  npm install --no-audit --no-fund playwright-core@latest
fi

shell_path() { find "$HOME_DIR/pw" -type f -name chrome-headless-shell -perm -u+x 2>/dev/null | head -1; }
if [ -z "$(shell_path)" ]; then
  # Playwright 不认识太新的发行版时，按它认识的最近一个 Ubuntu 取同一份构建。
  PLAYWRIGHT_BROWSERS_PATH="$HOME_DIR/pw" node_modules/.bin/playwright-core install chromium-headless-shell \
    || PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 PLAYWRIGHT_BROWSERS_PATH="$HOME_DIR/pw" node_modules/.bin/playwright-core install chromium-headless-shell
fi
BIN="$(shell_path)"
[ -n "$BIN" ] || { echo "没有取到 chrome-headless-shell" >&2; exit 1; }

LIBS="$HOME_DIR/root/usr/lib/x86_64-linux-gnu"
fetch() { (cd "$HOME_DIR/debs" && apt-get download "$@" >/dev/null && for deb in *.deb; do dpkg -x "$deb" "$HOME_DIR/root"; done); }
missing() { LD_LIBRARY_PATH="$LIBS" ldd "$BIN" | awk '/not found/ {print $1}' | sort -u; }

if [ -n "$(missing)" ]; then
  fetch libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libgbm1 libnspr4 libnss3 \
    libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 libxrender1 libxres1 libdrm2 libwayland-server0 libxi6
fi
if [ -n "$(missing)" ]; then
  echo "还缺这些共享库（按名字找到对应的包，加进上面的列表）：" >&2
  missing >&2
  exit 1
fi
# 中文（Noto CJK）、西文（Liberation，度量与 Arial / Helvetica 相同）、表情。
[ -d "$HOME_DIR/root/usr/share/fonts/opentype/noto" ] || fetch fonts-noto-cjk fonts-noto-color-emoji
[ -d "$HOME_DIR/root/usr/share/fonts/truetype/liberation" ] || fetch fonts-liberation

cat > "$HOME_DIR/fonts.conf" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$HOME_DIR/root/usr/share/fonts</dir>
  <cachedir>$HOME_DIR/fontcache</cachedir>
  <alias><family>sans-serif</family><prefer><family>Liberation Sans</family><family>Noto Sans CJK SC</family><family>Noto Color Emoji</family></prefer></alias>
  <alias><family>serif</family><prefer><family>Liberation Serif</family><family>Noto Serif CJK SC</family></prefer></alias>
  <alias><family>monospace</family><prefer><family>Liberation Mono</family><family>Noto Sans Mono CJK SC</family></prefer></alias>
  <alias><family>system-ui</family><prefer><family>Liberation Sans</family><family>Noto Sans CJK SC</family></prefer></alias>
</fontconfig>
EOF

LD_LIBRARY_PATH="$LIBS" FONTCONFIG_FILE="$HOME_DIR/fonts.conf" "$BIN" --version
echo "就绪：$HOME_DIR"
