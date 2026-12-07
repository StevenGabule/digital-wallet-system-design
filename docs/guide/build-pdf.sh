#!/usr/bin/env bash
# Rebuilds digital-wallet-overview.pdf from overview.html with headless Chrome.
#
#   bash docs/guide/build-pdf.sh
#
# Set CHROME to the browser binary if it is not at the default macOS path. Links to other
# guide pages are turned into plain text first, because Chrome would otherwise write them into
# the PDF as absolute file:// URLs that carry your home folder's path. Same-page #anchors stay
# as clickable links inside the PDF.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

python3 - "$HERE/overview.html" "$WORK/overview.html" "$HERE/assets/guide.css" <<'PY'
import re, sys
src, dst, css = sys.argv[1:4]
t = open(src, encoding='utf-8').read()
t = t.replace('href="assets/guide.css"', 'href="file://' + css + '"')
t = re.sub(r'<script[^>]*></script>', '', t)
t = re.sub(r'<a\s+[^>]*href="(?!#)[^"]*"[^>]*>(.*?)</a>', r'<span class="xref">\1</span>', t, flags=re.S)
open(dst, 'w', encoding='utf-8').write(t)
PY

"$CHROME" --headless --disable-gpu --no-pdf-header-footer \
  --print-to-pdf="$HERE/digital-wallet-overview.pdf" "file://$WORK/overview.html" 2>/dev/null
echo "wrote $HERE/digital-wallet-overview.pdf"
