#!/usr/bin/env bash
# 从 Linux .deb 组装 tar.gz 免安装包。
#
# 用法：scripts/make-linux-tar.sh <deb-arch> <deb-path> [output-dir]
#   deb-arch: amd64 | arm64（也接受 x86_64 / aarch64）
#
# 产物：
#   .release_tmp/YiziMarkdown_<version>_linux-<x64|arm64>.tar.gz
#   .release_tmp/YiziMarkdown_<version>_linux-<x64|arm64>.tar.gz.sha256
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: $0 <amd64|arm64> <path-to.deb> [output-dir]" >&2
  exit 1
fi

DEB_ARCH="$1"
DEB_PATH="$2"
OUT_DIR="${3:-.release_tmp}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

case "$DEB_ARCH" in
  amd64|x86_64|x64) SUFFIX="x64" ;;
  arm64|aarch64) SUFFIX="arm64" ;;
  *)
    echo "unsupported deb arch: $DEB_ARCH (expected amd64 or arm64)" >&2
    exit 1
    ;;
esac

if [ ! -f "$DEB_PATH" ]; then
  echo "deb not found: $DEB_PATH" >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
NAME="YiziMarkdown_${VERSION}_linux-${SUFFIX}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

dpkg-deb -x "$DEB_PATH" "$WORK/root"

BIN="$WORK/root/usr/bin/yizimarkdown"
if [ ! -f "$BIN" ]; then
  BIN="$(find "$WORK/root/usr/bin" -maxdepth 1 -type f -name 'yizimarkdown*' | head -n 1 || true)"
fi
if [ -z "${BIN:-}" ] || [ ! -f "$BIN" ]; then
  echo "yizimarkdown binary not found in $DEB_PATH" >&2
  exit 1
fi

RES_DIR="$WORK/root/usr/lib/YiziMarkdown"
if [ ! -d "$RES_DIR" ]; then
  RES_DIR="$(find "$WORK/root/usr/lib" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)"
fi
if [ -z "${RES_DIR:-}" ] || [ ! -d "$RES_DIR" ]; then
  echo "resource directory not found in $DEB_PATH" >&2
  exit 1
fi

STAGE="$WORK/$NAME"
mkdir -p "$STAGE"

# 可执行文件与资源放在同一级：便携包没有 /usr/lib/YiziMarkdown，
# 应用会回落到 exe 同级读取 themes / templates / skills / docs。
cp "$BIN" "$STAGE/yizimarkdown"
chmod +x "$STAGE/yizimarkdown"
cp -a "$RES_DIR/." "$STAGE/"

cp "$ROOT/src-tauri/linux/README-portable.md" "$STAGE/README-linux.md"
if [ -f "$ROOT/LICENSE" ]; then
  cp "$ROOT/LICENSE" "$STAGE/LICENSE"
fi

cat > "$STAGE/YiziMarkdown.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=YiziMarkdown
Comment=A sleek Markdown editor
Exec=yizimarkdown %F
Icon=yizimarkdown
Terminal=false
Categories=Office;TextEditor;
MimeType=text/markdown;
StartupWMClass=yizimarkdown
EOF

ICON="$(find "$WORK/root/usr/share/icons" -type f -name '*.png' | head -n 1 || true)"
if [ -z "$ICON" ] && [ -f "$ROOT/src-tauri/icons/icon.png" ]; then
  ICON="$ROOT/src-tauri/icons/icon.png"
fi
if [ -n "$ICON" ] && [ -f "$ICON" ]; then
  mkdir -p "$STAGE/icons"
  cp "$ICON" "$STAGE/icons/yizimarkdown.png"
fi

mkdir -p "$OUT_DIR"
TARBALL="$OUT_DIR/${NAME}.tar.gz"
tar -C "$WORK" -czf "$TARBALL" "$NAME"

(
  cd "$OUT_DIR"
  sha256sum "$(basename "$TARBALL")" > "$(basename "$TARBALL").sha256"
)

echo "created $TARBALL"
