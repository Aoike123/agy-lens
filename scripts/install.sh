#!/usr/bin/env bash
set -euo pipefail

REPO="Aoike123/agy-lens"
PLUGIN_NAME="agy-lens"
PLUGINS_ROOT="${HOME}/.gemini/config/plugins"
TARGET_DIR="${PLUGINS_ROOT}/${PLUGIN_NAME}"
LEGACY_PULSE_DIR="${PLUGINS_ROOT}/antigravity-pulse"
LEGACY_DESKTOP_DIR="${PLUGINS_ROOT}/desktop-context"

VERSION=""
DRY_RUN=0
SHOW_HELP=0

for arg in "$@"; do
  case "$arg" in
    --dry-run|-n)
      DRY_RUN=1
      ;;
    --help|-h)
      SHOW_HELP=1
      ;;
    -*)
      echo "Error: unknown option '$arg'" >&2
      echo "Usage: $0 [--dry-run] [version]" >&2
      exit 2
      ;;
    *)
      if [ -z "$VERSION" ]; then
        VERSION="$arg"
      else
        echo "Error: unexpected argument '$arg'" >&2
        echo "Usage: $0 [--dry-run] [version]" >&2
        exit 2
      fi
      ;;
  esac
done

if [ "$SHOW_HELP" -eq 1 ]; then
  cat <<EOF
Agy Lens (${PLUGIN_NAME}) Installer

Usage:
  $0 [--dry-run] [version]

Options:
  --dry-run, -n   Print planned download URL and target paths without modifying files
  --help, -h      Show this help message and exit

Arguments:
  version         Optional release tag or SemVer (e.g. 2.2.0 or v2.2.0). Defaults to latest.
EOF
  exit 0
fi

if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *) TAG="v${VERSION}" ;;
  esac
  RELEASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  ZIP_NAME="${PLUGIN_NAME}-${TAG}.zip"
else
  RELEASE_URL="https://github.com/${REPO}/releases/latest/download"
  ZIP_NAME="${PLUGIN_NAME}.zip"
fi
URL="${RELEASE_URL}/${ZIP_NAME}"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Agy Lens installer"
  echo "[dry-run] Repository:   ${REPO}"
  echo "[dry-run] Download URL: ${URL}"
  echo "[dry-run] Target dir:   ${TARGET_DIR}"
  if [ -e "$LEGACY_PULSE_DIR" ] && [ "$LEGACY_PULSE_DIR" != "$TARGET_DIR" ]; then
    echo "[dry-run] Would remove legacy install: ${LEGACY_PULSE_DIR}"
  fi
  if [ -e "$LEGACY_DESKTOP_DIR" ]; then
    echo "[dry-run] Note: Legacy folder exists at ${LEGACY_DESKTOP_DIR}"
  fi
  exit 0
fi

for cmd in curl unzip; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required. Please install $cmd and re-run. (缺少命令: $cmd)" >&2
    exit 1
  fi
done

if command -v sha256sum >/dev/null 2>&1; then
  HASH_CMD=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  HASH_CMD=(shasum -a 256)
else
  echo "Error: sha256sum or shasum is required to verify the release." >&2
  exit 1
fi

LOCK_DIR="${PLUGINS_ROOT}/.agy-lens-install.lock"
BACKUP_DIR="${TARGET_DIR}.bak.$$"
RESTORE_BACKUP=0

path_exists() {
  [[ -e "$1" || -L "$1" ]]
}

cleanup() {
  local status=$?
  if [ "$RESTORE_BACKUP" -eq 1 ] && path_exists "$BACKUP_DIR"; then
    if { ! path_exists "$TARGET_DIR" || mv "$TARGET_DIR" "$LOCK_DIR/failed-install"; } &&
       mv "$BACKUP_DIR" "$TARGET_DIR"; then
      echo "Restored previous install: ${TARGET_DIR}" >&2
    else
      echo "Error: could not restore previous install from ${BACKUP_DIR}" >&2
    fi
    status=1
  fi
  rm -rf "$LOCK_DIR"
  exit "$status"
}

mkdir -p "$PLUGINS_ROOT"
if ! mkdir -m 700 "$LOCK_DIR"; then
  echo "Error: could not acquire install lock: ${LOCK_DIR}" >&2
  exit 1
fi
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

ZIP_PATH="${LOCK_DIR}/${PLUGIN_NAME}.zip"
SUMS_PATH="${LOCK_DIR}/SHA256SUMS.txt"
EXTRACT_DIR="${LOCK_DIR}/extract"
mkdir "$EXTRACT_DIR"

echo "Downloading Agy Lens (${URL})..."
curl -fsSL --connect-timeout 15 --max-time 180 "$URL" -o "$ZIP_PATH"
curl -fsSL --connect-timeout 15 --max-time 180 "${RELEASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH"

EXPECTED_HASH=$(awk -v name="$ZIP_NAME" '
  { sub(/\r$/, "") }
  NF == 2 && ($2 == name || $2 == "*" name) { print tolower($1) }
' "$SUMS_PATH")
if ! [[ "$EXPECTED_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: expected one SHA-256 entry for ${ZIP_NAME} in SHA256SUMS.txt" >&2
  exit 1
fi
ACTUAL_HASH=$("${HASH_CMD[@]}" < "$ZIP_PATH")
if [ "${ACTUAL_HASH%% *}" != "$EXPECTED_HASH" ]; then
  echo "Error: SHA-256 mismatch for ${ZIP_NAME}" >&2
  exit 1
fi

echo "Extracting package..."
unzip -q "$ZIP_PATH" -d "$EXTRACT_DIR"

SRC_DIR="${EXTRACT_DIR}/${PLUGIN_NAME}"
for file in plugin.json sidecars/agy-lens/main.mjs sidecars/agy-lens/sidecar.json sidecars/agy-lens/web/index.html; do
  if [ ! -f "${SRC_DIR}/${file}" ]; then
    echo "Error: invalid package (missing ${PLUGIN_NAME}/${file})" >&2
    exit 1
  fi
done

if path_exists "$TARGET_DIR"; then
  if path_exists "$BACKUP_DIR"; then
    echo "Error: backup path already exists: ${BACKUP_DIR}" >&2
    exit 1
  fi
  RESTORE_BACKUP=1
  mv "$TARGET_DIR" "$BACKUP_DIR"
fi
mv "$SRC_DIR" "$TARGET_DIR"
if [ "$RESTORE_BACKUP" -eq 1 ]; then
  DATA_PATH="sidecars/agy-lens/.data"
  if path_exists "$BACKUP_DIR/$DATA_PATH"; then
    rm -rf "$TARGET_DIR/$DATA_PATH"
    cp -a "$BACKUP_DIR/$DATA_PATH" "$TARGET_DIR/$DATA_PATH"
  fi
  RESTORE_BACKUP=0
  rm -rf "$BACKUP_DIR"
fi

if [ -e "$LEGACY_PULSE_DIR" ] && [ "$LEGACY_PULSE_DIR" != "$TARGET_DIR" ]; then
  rm -rf "$LEGACY_PULSE_DIR"
  echo "Removed legacy plugin folder: ${LEGACY_PULSE_DIR}"
fi

echo ""
echo "Agy Lens installed to: ${TARGET_DIR}"
echo ""
echo "Next steps / 接下来只需 3 步:"
echo "  1. Restart Antigravity 2.0 / 重启 Antigravity"
echo "  2. Open Customizations -> Installed, and enable 'Agy Lens' / 在设置 Customizations -> Installed 中启用 Agy Lens"
echo "  3. Open any conversation and open 'Agy Lens' in the right-side pane / 打开任意对话，在右侧边栏打开 Agy Lens"

if [ -e "$LEGACY_DESKTOP_DIR" ]; then
  echo ""
  echo "Note: Legacy folder found at ${LEGACY_DESKTOP_DIR}. Remove or disable it to avoid duplicate panels."
fi
