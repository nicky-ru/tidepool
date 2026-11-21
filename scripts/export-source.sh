#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output="${1:?Pass an absolute export directory}"
case "$output" in /*) ;; *) echo 'Export directory must be absolute' >&2; exit 1;; esac
if test -n "$(git status --porcelain)"; then echo 'Commit intended source before exporting' >&2; exit 1; fi
mkdir -p "$output"
git archive --format=zip --prefix=reactive402/ HEAD -o "$output/reactive402-source.zip"
git bundle create "$output/reactive402-history.bundle" --all
git bundle verify "$output/reactive402-history.bundle"
sha256sum "$output/reactive402-source.zip" "$output/reactive402-history.bundle" > "$output/SHA256SUMS.txt"
git rev-parse HEAD > "$output/COMMIT.txt"
