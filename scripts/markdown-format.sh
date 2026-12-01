#!/usr/bin/env bash
# Check or fix the formatting of tracked Markdown with prettier, at the version
# CI pins.
#
# Usage:
#   scripts/markdown-format.sh --check    # every tracked .md (CI, release-check)
#   scripts/markdown-format.sh --staged   # the staged content of staged .md (pre-commit)
#   scripts/markdown-format.sh --fix      # rewrite every tracked .md in place
#
# The version is read from .github/workflows/ci.yml (PRETTIER_VERSION), so the
# hook, scripts/release-check.sh and CI cannot format differently; prettier
# releases do change Markdown output. Options live in .prettierrc.json, which
# also stops an editor applying someone's personal prettier config.
#
# --staged checks what will be committed, not the working tree: the staged
# blobs are copied into a scratch tree at their own paths and checked there, in
# one prettier run. If prettier cannot be fetched (no network, nothing cached)
# it warns and exits 0, since CI checks the same thing.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
version="$(grep -oP '^\s+PRETTIER_VERSION:\s*\K\S+' .github/workflows/ci.yml | head -1)"
if [ -z "$version" ]; then
  echo "markdown-format.sh: could not read PRETTIER_VERSION from ci.yml" >&2
  exit 2
fi
prettier=(npx --yes "prettier@$version" --config "$root/.prettierrc.json")

mode="${1:-}"
case "$mode" in
  --check | --fix)
    mapfile -t files < <(git ls-files -- '*.md')
    [ "${#files[@]}" -gt 0 ] || exit 0
    if [ "$mode" = --fix ]; then
      "${prettier[@]}" --log-level warn --write -- "${files[@]}"
    elif ! "${prettier[@]}" --log-level warn --check -- "${files[@]}"; then
      echo "markdown-format.sh: run scripts/markdown-format.sh --fix" >&2
      exit 1
    fi
    ;;
  --staged)
    mapfile -t files < <(git diff --cached --name-only --diff-filter=ACMR -- '*.md')
    [ "${#files[@]}" -gt 0 ] || exit 0
    if ! "${prettier[@]}" --version >/dev/null 2>&1; then
      echo "pre-commit: prettier $version unavailable; Markdown format not checked (CI will)" >&2
      exit 0
    fi
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    for f in "${files[@]}"; do
      mkdir -p "$tmp/$(dirname "$f")"
      git show ":$f" >"$tmp/$f"
    done
    if ! (cd "$tmp" && "${prettier[@]}" --log-level warn --check -- "${files[@]}"); then
      echo "pre-commit: staged Markdown is not formatted; run scripts/markdown-format.sh --fix and re-stage" >&2
      exit 1
    fi
    ;;
  *)
    echo "usage: scripts/markdown-format.sh --check | --staged | --fix" >&2
    exit 2
    ;;
esac
