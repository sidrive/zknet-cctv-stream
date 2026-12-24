#!/usr/bin/env bash
# Dijalankan di STB. Aman dipakai untuk setup pertama MAUPUN update berikutnya.
#   REPO_DIR (default: folder induk dari skrip ini, jadi bebas di mana repo diletakkan)
#   BRANCH (default: branch yang sedang aktif)
set -euo pipefail
REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$REPO_DIR"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if [ "$NODE_MAJOR" -lt 20 ] || { [ "$NODE_MAJOR" -eq 20 ] && [ "$NODE_MINOR" -lt 6 ]; }; then
  echo "Node >= 20.6 dibutuhkan (terpasang: $(node -v))" >&2; exit 1
fi
command -v ffmpeg >/dev/null || { echo "ffmpeg belum terpasang: apt install -y ffmpeg" >&2; exit 1; }
command -v pm2 >/dev/null || { echo "pm2 belum terpasang: npm i -g pm2" >&2; exit 1; }
[ -f .env ] || { echo ".env belum ada: cp .env.example .env lalu isi (PORT, DATA_DIR, SETUP_TOKEN, ...)" >&2; exit 1; }

BRANCH="${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
OLD_HEAD="$(git rev-parse HEAD)"
git fetch origin "$BRANCH"
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"

# Hanya dependency server (web sudah ter-build di web/dist). better-sqlite3 memakai binary arm64 siap-pakai.
npm ci --omit=dev -w server

if pm2 describe zknet-cctv >/dev/null 2>&1; then
  pm2 restart zknet-cctv --update-env
else
  pm2 start ecosystem.config.cjs --only zknet-cctv
fi

# Perekam NVR (hanya bila RECORD_ROOTS diisi). Di-restart HANYA bila kodenya ikut berubah,
# supaya update tampilan web tidak memutus rekaman. Setelah mengubah .env: pm2 restart zknet-recorder
if grep -qE '^RECORD_ROOTS=[[:space:]]*[^[:space:]]' .env; then
  command -v ffprobe >/dev/null || { echo "ffprobe tidak ditemukan (bagian dari paket ffmpeg)" >&2; exit 1; }
  if ! pm2 describe zknet-recorder >/dev/null 2>&1; then
    pm2 start ecosystem.config.cjs --only zknet-recorder
  elif ! git diff --quiet "$OLD_HEAD" HEAD -- server/dist/recorder.js server/dist/recording server/dist/config.js server/dist/db.js server/package.json package-lock.json; then
    pm2 restart zknet-recorder
  else
    echo "Kode perekam tidak berubah, rekaman tidak diputus."
  fi
fi
pm2 save

PORT="$(grep -E '^PORT=' .env | cut -d= -f2 || true)"; PORT="${PORT:-8080}"
sleep 2
curl -fsS "http://127.0.0.1:${PORT}/api/health" && echo "  <- health OK (port ${PORT})"
