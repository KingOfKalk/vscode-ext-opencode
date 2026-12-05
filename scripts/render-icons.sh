#!/usr/bin/env bash
# Renders the extension icon media/icon.png (128x128, transparent corners) from its source media/icon.svg
# with the headless Chromium of the Playwright container, so the PNG is reproducible and the same on
# every machine (the only fonts and rasteriser the committed images share, see AGENTS.md).
# Usage: scripts/render-icons.sh [--preview <out.png>]
# --preview draws both icons at 16, 24, 32 px (Activity Bar) and the extension icon at 128 and 32 px
# on a light and a dark background into <out.png> (not committed; for a PR description).
# Needs docker; check `docker ps` first, only one heavy container runs at a time.
set -euo pipefail

# The version of the pulled Playwright image; its Chromium revision is 1255. Look up the latest
# stable tag before changing it (AGENTS.md, Dependencies).
image=mcr.microsoft.com/playwright:v1.65.1-noble
chrome=/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell

if [ "$#" -ne 0 ] && { [ "$#" -ne 2 ] || [ "$1" != --preview ]; }; then
  echo "usage: $0 [--preview <out.png>]" >&2
  exit 1
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Runs the container with the repository and the scratch directory mounted at their own paths.
render() { # <width> <height> <html or svg file> <out.png>
  docker run --rm --entrypoint "$chrome" --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$root":"$root":ro -v "$scratch":"$scratch" "$image" \
    --no-sandbox --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --default-background-color=00000000 --window-size="$1,$2" \
    --screenshot="$4" "file://$3" > /dev/null 2>&1
}

if [ "$#" -eq 0 ]; then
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
{
  cat <<'HTML'
<!doctype html><meta charset="utf-8"><style>
body{margin:0;font:12px sans-serif}
.row{display:flex;align-items:center;gap:16px;padding:12px 16px}
.row b{width:48px}.row i{width:24px}
.light{background:#fff;color:#424242}.dark{background:#1e1e1e;color:#c5c5c5}
</style>
HTML
  row light light
  row dark dark
} > "$scratch/preview.html"
render 440 300 "$scratch/preview.html" "$scratch/preview.png"
cp "$scratch/preview.png" "$2"
