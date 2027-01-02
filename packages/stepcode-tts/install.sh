#!/bin/sh
set -eu

package_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)

if ! command -v step >/dev/null 2>&1; then
  printf '%s\n' "step is required on PATH" >&2
  exit 1
fi

if version=$(step --version); then
  :
else
  printf 'Step Code TTS requires Step Code 0.3.1. Found %s.\n' "$version" >&2
  exit 1
fi

if [ "$version" != "0.3.1" ]; then
  printf 'Step Code TTS requires Step Code 0.3.1. Found %s.\n' "$version" >&2
  exit 1
fi

exec step install "$package_dir" "$@"
