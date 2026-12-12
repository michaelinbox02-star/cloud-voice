#!/usr/bin/env bash
# Install the Cloud Voice worker without Docker (containers, plain Linux hosts).
#
#   bash scripts/native-install.sh [--root DIR] [--env-file FILE] [extra install.py options]
#
# Fetches a pinned uv into <root>/bin, lets uv provide Python, then hands over to
# worker/native/install.py. Everything lands under the root folder.
set -euo pipefail

UV_VERSION="0.13.14"
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="${CLOUD_VOICE_HOME:-$HOME/cloud-voice-runtime}"
passthrough=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) root="$2"; shift 2 ;;
    *) passthrough+=("$1"); shift ;;
  esac
done
mkdir -p "${root}/bin"
root="$(cd "${root}" && pwd)"

uv="${root}/bin/uv"
if [[ ! -x "${uv}" ]] || [[ "$("${uv}" --version 2>/dev/null | awk '{print $2}')" != "${UV_VERSION}" ]]; then
  case "$(uname -m)" in
    x86_64 | amd64) target="x86_64-unknown-linux-gnu" ;;
    aarch64 | arm64) target="aarch64-unknown-linux-gnu" ;;
    *) echo "Unsupported CPU architecture: $(uname -m)" >&2; exit 1 ;;
  esac
  url="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${target}.tar.gz"
  echo "Fetching uv ${UV_VERSION}..."
  tmp="$(mktemp -d)"
  if command -v curl >/dev/null 2>&1; then
    curl --fail --location --silent --show-error --retry 4 "${url}" -o "${tmp}/uv.tar.gz"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "${tmp}/uv.tar.gz" "${url}"
  else
    echo "curl or wget is required to download uv." >&2
    exit 1
  fi
  tar -xzf "${tmp}/uv.tar.gz" -C "${tmp}"
  install -m 0755 "${tmp}/uv-${target}/uv" "${uv}"
  rm -rf "${tmp}"
fi

# Base images may preset uv's variables; keep everything inside the root.
for name in $(env | sed -n 's/^\(UV_[A-Z0-9_]*\)=.*/\1/p'); do unset "${name}"; done
export UV_CACHE_DIR="${root}/cache/uv"
export UV_PYTHON_INSTALL_DIR="${root}/python"
export UV_PYTHON_PREFERENCE="only-managed"
export UV_NO_PROGRESS=1
export UV_PYTHON_INSTALL_BIN=0
exec "${uv}" run --no-project --python 3.12 "${repo_dir}/worker/native/install.py" \
  --root "${root}" --uv "${uv}" ${passthrough[@]+"${passthrough[@]}"}
