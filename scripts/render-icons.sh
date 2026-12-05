#!/usr/bin/env bash
# Builds the icon assets in containers, so they are reproducible:
# - media/icon.png (128x128, transparent corners) from media/icon.svg, with the headless Chromium of
#   the Playwright container (the one rasteriser and set of fonts the committed images share);
# - media/opencode.woff, the icon font of the product icon `opencode-icon` (Status Bar), from the
#   filled glyph media/glyphs/opencode-icon.svg, with fantasticon in the Node container (run through
#   npx, never a dependency of this repository).
# Usage: scripts/render-icons.sh [--preview <out.png>]
# --preview draws both icons at 16, 24, 32 px (Activity Bar), the extension icon at 128 and 32 px and
# the Status Bar item with the font (16 px) on a light and a dark background into <out.png> (not
# committed; for a PR description). It needs media/opencode.woff, so run it after a build.
# Needs docker; check `docker ps` first, only one heavy container runs at a time.
set -euo pipefail

# The version of the pulled Playwright image; its Chromium revision is 1255. Look up the latest
# stable tag before changing it (AGENTS.md, Dependencies).
image=mcr.microsoft.com/playwright:v1.65.1-noble
chrome=/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell
# The font generator: latest stable on npm (`npm view fantasticon version`), pinned exactly.
node_image=node:26.13.1-trixie-slim
fantasticon=fantasticon@4.1.0
# The glyph's code point (private use area), as `fontCharacter` "\E001" in package.json.
codepoint=57345

if [ "$#" -ne 0 ] && { [ "$#" -ne 2 ] || [ "$1" != --preview ]; }; then
  echo "usage: $0 [--preview <out.png>]" >&2
  exit 1
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Runs headless Chromium with the repository and the scratch directory mounted at their own paths.
render() { # <width> <height> <html or svg file> <out.png>
  docker run --rm --entrypoint "$chrome" --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$root":"$root":ro -v "$scratch":"$scratch" "$image" \
    --no-sandbox --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --default-background-color=00000000 --window-size="$1,$2" \
    --screenshot="$4" "file://$3" > /dev/null 2>&1
}

# Builds the icon font from media/glyphs: one glyph per SVG there, named like the file.
build_font() {
  local cache=/workspaces/.cache/npm
  mkdir -p "$cache" "$scratch/font"
  cat > "$scratch/fantasticonrc.json" <<JSON
{
  "inputDir": "$root/media/glyphs",
  "outputDir": "$scratch/font",
  "name": "opencode",
  "fontTypes": ["woff"],
  "assetTypes": ["json"],
  "fontHeight": 1024,
  "normalize": true,
  "codepoints": { "opencode-icon": $codepoint }
}
JSON
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache="$cache" \
    -v "$root":"$root":ro -v "$scratch":"$scratch" -v "$cache":"$cache" -w "$scratch" \
    "$node_image" npx --yes --ignore-scripts "$fantasticon" --config "$scratch/fantasticonrc.json" \
    >&2
  cp "$scratch/font/opencode.woff" "$root/media/opencode.woff"
}

if [ "$#" -eq 0 ]; then
  build_font
  render 128 128 "$root/media/icon.svg" "$scratch/icon.png"
  cp "$scratch/icon.png" "$root/media/icon.png"
  exit 0
fi

# The Activity Bar icon is inline so that currentColor takes the colour of the row.
bar="$(sed 's/ width="24" height="24"//' "$root/media/opencode.svg")"
cell() { # <size> <svg or img markup>
  printf '<span style="width:%spx;height:%spx;display:inline-block">%s</span>' "$1" "$1" "$2"
}
row() { # <class> <label>
  printf '<div class="row %s"><b>%s</b>' "$1" "$2"
  for size in 16 24 32; do
    cell "$size" "$bar" | sed 's/<svg /<svg width="100%" height="100%" /'
  done
  printf '<i></i>'
  printf '<img src="file://%s/media/icon.png" width="128" height="128">' "$root"
  printf '<img src="file://%s/media/icon.png" width="32" height="32">' "$root"
  printf '</div>'
}
# The Status Bar item as VS Code draws it: the glyph at 16 px in front of 13 px text.
status() { # <class> <label>
  printf '<div class="bar %s"><b>%s</b>' "$1" "$2"
  printf '<span><span class="oc">&#xE001;</span>   connecting</span>'
  printf '<span><span class="oc">&#xE001;</span>   <i class="ci"></i> 2   <i class="ci"></i> 1   <i class="ci"></i> 1</span>'
  printf '<span><span class="oc">&#xE001;</span></span>'
  printf '</div>'
}
{
  cat <<HTML
<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:oc;src:url("file://$root/media/opencode.woff") format("woff")}
body{margin:0;font:12px sans-serif}
.row{display:flex;align-items:center;gap:16px;padding:12px 16px}
.row b{width:48px}.row i{width:24px}
.light{background:#fff;color:#424242}.dark{background:#1e1e1e;color:#c5c5c5}
.bar{display:flex;align-items:center;gap:24px;white-space:pre;height:28px;padding:0 16px;font:13px sans-serif}
.bar b{width:48px;font-size:12px}.ci{display:inline-block;width:14px;height:14px;margin:0 1px;border:1px solid currentColor;border-radius:3px;vertical-align:text-bottom;box-sizing:border-box}
.bar.light{background:#f8f8f8;color:#3b3b3b}.bar.dark{background:#181818;color:#cccccc}
.oc{font:normal normal 16px/1 oc;display:inline-block;vertical-align:text-bottom}
</style>
HTML
  row light light
  row dark dark
  status light light
  status dark dark
} > "$scratch/preview.html"
render 440 360 "$scratch/preview.html" "$scratch/preview.png"
cp "$scratch/preview.png" "$2"
