#!/bin/sh
# Regenerate with fonttools + brotli. Keep this range in sync with design.css.
set -eu
cd "$(dirname "$0")/../public/fonts"
for font in Geist-Variable GeistMono-Variable GeistPixel-Square GeistPixel-Circle; do
  pyftsubset "$font.woff2" --flavor=woff2 --output-file="$font-latin.woff2" \
    --unicodes='U+0000-00FF,U+2000-206F,U+20AC,U+2190-21FF,U+2212,U+2318'
done
