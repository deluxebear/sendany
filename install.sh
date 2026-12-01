#!/usr/bin/env bash
set -euo pipefail

REPO="${SENDANY_REPO:-deluxebear/sendany}"
VERSION="${SENDANY_VERSION:-latest}"
BIN_NAME="sendany"

log() {
  printf '[sendany] %s\n' "$*"
}

err() {
  printf '[sendany] ERROR: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1
}

download_file() {
  local url="$1"
  local dest="$2"
  if need_cmd curl; then
    curl -fsSL "$url" -o "$dest"
  elif need_cmd wget; then
    wget -qO "$dest" "$url"
  else
    err "Neither curl nor wget was found. Please install curl or wget and retry."
  fi
}

verify_sha256() {
  local file="$1"
  local sums_file="$2"
  local archive_name
  archive_name="$(basename "$file")"

  local expected
  expected="$(awk -v target="$archive_name" '$2 == target || $2 == ("*" target) { print $1; exit }' "$sums_file")"
  if [[ -z "$expected" ]]; then
    err "Checksum entry for ${archive_name} not found in SHA256SUMS.txt."
  fi

  local actual=""
  if need_cmd sha256sum; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif need_cmd shasum; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  elif need_cmd openssl; then
    actual="$(openssl dgst -sha256 "$file" | awk '{print $NF}')"
  else
    err "No SHA-256 verification tool found (sha256sum, shasum, or openssl)."
  fi

  if [[ "$actual" != "$expected" ]]; then
    err "SHA-256 verification failed for ${archive_name}: expected ${expected}, got ${actual}."
  fi
}

detect_os() {
  local uname_s
  uname_s="$(uname -s)"
  case "$uname_s" in
    Linux)
      echo "linux"
      ;;
    Darwin)
      echo "macos"
      ;;
    *)
      err "Unsupported OS: ${uname_s}. Prebuilt binaries are available at https://github.com/${REPO}/releases"
      ;;
  esac
}

detect_arch() {
  local uname_m
  uname_m="$(uname -m)"
  case "$uname_m" in
    x86_64|amd64)
      echo "x86_64"
      ;;
    aarch64|arm64)
      echo "aarch64"
      ;;
    *)
      err "Unsupported architecture: ${uname_m}. Prebuilt binaries are available at https://github.com/${REPO}/releases"
      ;;
  esac
}

resolve_install_dir() {
  if [[ -n "${SENDANY_INSTALL_DIR:-}" ]]; then
    echo "${SENDANY_INSTALL_DIR}"
    return
  fi

  if [[ "$(id -u)" -eq 0 ]] || [[ -d /usr/local/bin && -w /usr/local/bin ]]; then
    echo "/usr/local/bin"
  else
    echo "${HOME}/.local/bin"
  fi
}

main() {
  if ! need_cmd tar; then
    err "tar is required to extract release archives."
  fi

  local os arch archive install_dir base_url version_label
  os="$(detect_os)"
  arch="$(detect_arch)"
  archive="${BIN_NAME}-${os}-${arch}.tar.gz"
  install_dir="$(resolve_install_dir)"

  if [[ "$VERSION" == "latest" ]]; then
    base_url="https://github.com/${REPO}/releases/latest/download"
    version_label="latest"
  else
    if [[ "$VERSION" != v* ]]; then
      VERSION="v${VERSION}"
    fi
    base_url="https://github.com/${REPO}/releases/download/${VERSION}"
    version_label="$VERSION"
  fi

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf -- "'"$tmp_dir"'"' EXIT

  log "Downloading ${archive} (${version_label}) from ${REPO}..."
  download_file "${base_url}/${archive}" "${tmp_dir}/${archive}" || \
    err "Failed to download ${base_url}/${archive}. Check release availability at https://github.com/${REPO}/releases"
  download_file "${base_url}/SHA256SUMS.txt" "${tmp_dir}/SHA256SUMS.txt" || \
    err "Failed to download ${base_url}/SHA256SUMS.txt."

  log "Verifying SHA-256 checksum..."
  verify_sha256 "${tmp_dir}/${archive}" "${tmp_dir}/SHA256SUMS.txt"

  tar -xzf "${tmp_dir}/${archive}" -C "${tmp_dir}"
  if [[ ! -f "${tmp_dir}/${BIN_NAME}" ]]; then
    err "Archive ${archive} did not contain expected binary '${BIN_NAME}'."
  fi

  mkdir -p "${install_dir}"
  install -m 755 "${tmp_dir}/${BIN_NAME}" "${install_dir}/${BIN_NAME}"

  log "Installed ${BIN_NAME} to ${install_dir}/${BIN_NAME}"
  if "${install_dir}/${BIN_NAME}" --version >/dev/null 2>&1; then
    log "Version: $("${install_dir}/${BIN_NAME}" --version)"
  fi

  if [[ ":${PATH}:" != *":${install_dir}:"* ]]; then
    printf '\n'
    log "Add ${install_dir} to your PATH to run '${BIN_NAME}' from anywhere:"
    printf '  export PATH="%s:$PATH"\n' "${install_dir}"
  fi

  printf '\n'
  log "Quick start:"
  printf '  %s\n' "${BIN_NAME}"
}

main "$@"
