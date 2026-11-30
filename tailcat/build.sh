#!/usr/bin/env bash
# Builds the page's tailcat listener: web/public/tailcat/unaws-tailcat.wasm.gz
# (decompressed in the browser) and Go's wasm_exec.js next to it.
set -euo pipefail
cd "$(dirname "$0")"
out=../web/public/tailcat
mkdir -p "$out"
export GOTOOLCHAIN="${GOTOOLCHAIN:-go1.27.4}"
GOOS=js GOARCH=wasm go build -trimpath -tags "$(cat build-tags.txt)" -ldflags "-s -w" -o "$out/unaws-tailcat.wasm" .
gzip -9nf "$out/unaws-tailcat.wasm"
install -m 644 "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/wasm_exec.js"
printf 'unaws-tailcat.wasm.gz: %s bytes\n' "$(wc -c < "$out/unaws-tailcat.wasm.gz" | tr -d ' ')"
