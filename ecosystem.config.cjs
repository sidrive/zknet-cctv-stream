// PM2 — jalankan dari root repo di STB:  pm2 start ecosystem.config.cjs
// Konfigurasi aplikasi dibaca dari file .env (lihat .env.example) lewat node --env-file (Node >= 20.6).
const fs = require('node:fs')
const path = require('node:path')

// Perekam NVR hanya dijalankan di server yang mengisi RECORD_ROOTS (instalasi live-only tidak berubah).
let envText = ''
try { envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8') } catch { /* .env belum ada */ }
const nvr = /^RECORD_ROOTS=\s*\S/m.test(envText)
// Nama file rekaman memakai jam lokal server.
const TZ = process.env.TZ || 'Asia/Jakarta'

module.exports = {
  apps: [
    {
      name: 'zknet-cctv',
      script: 'server/dist/index.js',
      cwd: __dirname,
      node_args: '--env-file=.env',
      instances: 1, // JANGAN dinaikkan: rate limit & manajer ffmpeg bersifat per-proses
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      kill_timeout: 5000, // beri waktu shutdown agar ffmpeg ikut dimatikan
      env: { NODE_ENV: 'production' },
    },
    ...(nvr ? [{
      name: 'zknet-recorder',
      script: 'server/dist/recorder.js',
      cwd: __dirname,
      node_args: '--env-file=.env',
      instances: 1, // instans kedua menolak jalan
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 3000,
      // Perekam sendiri yang menghentikan ffmpeg-nya. Sinyal kedua dari PM2 membuat ffmpeg batal menutup segmen.
      treekill: false,
      kill_timeout: 10000, // beri waktu ffmpeg menutup segmen terakhir
      env: { NODE_ENV: 'production', TZ },
    }] : []),
  ],
}
