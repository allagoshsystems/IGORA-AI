#!/usr/bin/env bash
set -euo pipefail

# IGORA AI — Verified Dual-GGUF & llama-server Downloader
# Downloads and validates:
#   1. Qwen3-1.7B-Q4_K_M.gguf (Thinking · 1.11 GB · 119 Languages · Coding · Terminal Agent)
#   2. SmolVLM2-500M-Video-Instruct-Q8_0.gguf (Vision & Video · 521 MB · JPG/PNG/MP4)
#   3. mmproj-SmolVLM2-500M-Video-Instruct-Q8_0.gguf (Multimodal vision projector)
#   4. llama-server Linux x64 binary + shared libraries

ROOT_DIR="${1:-.igora-gguf}"
BIN_DIR="${ROOT_DIR}/bin"
MODELS_DIR="${ROOT_DIR}/models"
MMPROJ_DIR="${ROOT_DIR}/mmproj"

LLAMA_URL="https://github.com/ggml-org/llama.cpp/releases/download/b13599/llama-b13599-bin-ubuntu-x64.tar.gz"
QWEN3_URL="https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf"
SMOLVLM_URL="https://huggingface.co/ggml-org/SmolVLM2-500M-Video-Instruct-GGUF/resolve/main/SmolVLM2-500M-Video-Instruct-Q8_0.gguf"
MMPROJ_URL="https://huggingface.co/ggml-org/SmolVLM2-500M-Video-Instruct-GGUF/resolve/main/mmproj-SmolVLM2-500M-Video-Instruct-Q8_0.gguf"

mkdir -p "${BIN_DIR}" "${MODELS_DIR}" "${MMPROJ_DIR}"

verify_gguf_file() {
  local file_path="$1"
  local min_bytes="$2"
  if [ ! -f "${file_path}" ]; then
    return 1
  fi
  local size
  size=$(wc -c < "${file_path}")
  if [ "${size}" -lt "${min_bytes}" ]; then
    echo "File ${file_path} is too small (${size} bytes < ${min_bytes} bytes)." >&2
    return 1
  fi
  local magic
  magic=$(head -c 4 "${file_path}" 2>/dev/null || true)
  if [ "${magic}" != "GGUF" ]; then
    echo "File ${file_path} does not start with a valid GGUF binary header." >&2
    return 1
  fi
  return 0
}

download_verified_gguf() {
  local url="$1"
  local dest="$2"
  local min_bytes="$3"
  local label="$4"

  if verify_gguf_file "${dest}" "${min_bytes}"; then
    echo "[OK] Already verified: ${label} ($(du -h "${dest}" | cut -f1))"
    return 0
  fi

  echo "[DL] Downloading ${label}..."
  local part="${dest}.part"
  rm -f "${part}"
  curl -fL --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 20 -o "${part}" "${url}"

  if ! verify_gguf_file "${part}" "${min_bytes}"; then
    rm -f "${part}"
    echo "[ERR] Verification failed for ${label}." >&2
    exit 1
  fi

  mv -f "${part}" "${dest}"
  echo "[OK] Verified GGUF header: ${label} ($(du -h "${dest}" | cut -f1))"
}

install_llama_server() {
  if [ -x "${BIN_DIR}/llama-server" ]; then
    echo "[OK] llama-server binary already installed."
  else
    echo "[DL] Downloading llama-server Linux x64 runtime..."
    local archive="${ROOT_DIR}/llama-server-bin.tar.gz"
    local tmp_dir="${ROOT_DIR}/extract_tmp"
    rm -rf "${tmp_dir}" "${archive}"
    mkdir -p "${tmp_dir}"
    curl -fL --retry 5 --retry-delay 3 --retry-all-errors -o "${archive}" "${LLAMA_URL}"
    tar -xzf "${archive}" -C "${tmp_dir}"
    local inner_dir
    inner_dir=$(find "${tmp_dir}" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)
    if [ -z "${inner_dir}" ]; then
      inner_dir="${tmp_dir}"
    fi
    cp -a "${inner_dir}/." "${BIN_DIR}/"
    rm -rf "${tmp_dir}" "${archive}"
  fi

  chmod +x "${BIN_DIR}/llama-server"

  # Keep llama-server + shared libraries; remove bulky unused CLI binaries
  for f in "${BIN_DIR}"/*; do
    base=$(basename "${f}")
    case "${base}" in
      llama-server|*.so|*.so.*|LICENSE) ;;
      llama-*|llama|ggml-rpc-server) rm -f "${f}" ;;
    esac
  done

  # Ensure versioned .so symlinks exist (critical after cache/snapshot restores)
  for f in "${BIN_DIR}"/lib*.so.*.*.*; do
    [ -e "${f}" ] || continue
    base=$(basename "${f}")
    major=$(echo "${base}" | sed -E 's/^(lib.+\.so\.[0-9]+)\.[0-9]+\.[0-9]+$/\1/')
    unver=$(echo "${base}" | sed -E 's/^(lib.+\.so)\.[0-9]+\.[0-9]+\.[0-9]+$/\1/')
    [ -e "${BIN_DIR}/${major}" ] || ln -sf "${base}" "${BIN_DIR}/${major}"
    [ -e "${BIN_DIR}/${unver}" ] || ln -sf "${base}" "${BIN_DIR}/${unver}"
  done

  echo "[OK] llama-server runtime verified:"
  LD_LIBRARY_PATH="${BIN_DIR}" "${BIN_DIR}/llama-server" --version | head -n 3
}

install_llama_server

download_verified_gguf \
  "${QWEN3_URL}" \
  "${MODELS_DIR}/Qwen3-1.7B-Q4_K_M.gguf" \
  900000000 \
  "Qwen3 1.7B (Thinking + 119 Languages + Coding)"

download_verified_gguf \
  "${SMOLVLM_URL}" \
  "${MODELS_DIR}/SmolVLM2-500M-Video-Instruct-Q8_0.gguf" \
  400000000 \
  "SmolVLM2 500M Video & Image Vision"

download_verified_gguf \
  "${MMPROJ_URL}" \
  "${MMPROJ_DIR}/mmproj-SmolVLM2-500M-Video-Instruct-Q8_0.gguf" \
  100000000 \
  "SmolVLM2 500M Vision Projector (mmproj)"

echo ""
echo "All IGORA AI GGUF models & llama-server runtime are downloaded and verified in ${ROOT_DIR}."
