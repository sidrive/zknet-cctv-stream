import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
export const config = {
    port: Number(env.PORT ?? 8080),
    dataDir: path.resolve(env.DATA_DIR ?? path.join(here, '../../data')),
    // Folder sementara untuk segmen HLS live view. Hanya buffer bergulir; rekaman ada di penyimpanan NVR.
    streamTmpDir: path.resolve(env.STREAM_TMP_DIR ?? path.join(os.tmpdir(), 'zknet-cctv')),
    webDir: path.resolve(env.WEB_DIR ?? path.join(here, '../../web/dist')),
    jwtSecret: env.JWT_SECRET || '',
    // Jika diisi, wizard setup admin pertama wajib menyertakan token ini.
    setupToken: env.SETUP_TOKEN || '',
    ffmpegPath: env.FFMPEG_PATH ?? 'ffmpeg',
    ffmpegIdleSeconds: Number(env.FFMPEG_IDLE_SECONDS ?? 30),
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    cookieSecure: env.COOKIE_SECURE === '1' || env.COOKIE_SECURE === 'true',
    // Probe kesehatan sumber kamera (online/offline). Set 0 untuk mematikan.
    probeCacheSeconds: Number(env.PROBE_CACHE_SECONDS ?? 60),
    probeTimeoutMs: Number(env.PROBE_TIMEOUT_MS ?? 4000),
    // Jeda minimum antar "Cek ulang" paksa (tombol di halaman Status). Anti banjir probe ke semua kamera.
    probeRefreshCooldownSeconds: Math.max(0, Number(env.PROBE_REFRESH_COOLDOWN_SECONDS ?? 30)),
    probeConcurrency: Math.max(1, Number(env.PROBE_CONCURRENCY ?? 5)),
    // Batas percobaan kode akses per IP per menit (anti tebak kode). Naikkan hanya
    // bila benar-benar perlu, mis. pada lingkungan uji otomatis.
    unlockRateLimit: Math.max(1, Number(env.UNLOCK_RATE_LIMIT ?? 10)),
    // ---------- Perekam (proses zknet-recorder) ----------
    ffprobePath: env.FFPROBE_PATH ?? 'ffprobe',
    // Folder induk yang boleh dijadikan penyimpanan rekaman, dipisah koma. Kosong = perekaman tidak bisa dipakai.
    recordRoots: (env.RECORD_ROOTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    // Panjang satu file rekaman, sejajar jam dinding (300 = 10.00, 10.05, ...).
    recordSegmentSeconds: Math.max(2, Number(env.RECORD_SEGMENT_SECONDS ?? 300)),
    // Seberapa sering pengaturan, penyimpanan, dan macetnya ffmpeg diperiksa.
    recordTickSeconds: Math.max(0.5, Number(env.RECORD_TICK_SECONDS ?? 5)),
    // File tidak bertambah selama ini = ffmpeg dianggap macet dan dijalankan ulang.
    recordStallSeconds: Math.max(3, Number(env.RECORD_STALL_SECONDS ?? 30)),
    // Seberapa sering rekaman lama dibersihkan.
    recordCleanupSeconds: Math.max(1, Number(env.RECORD_CLEANUP_SECONDS ?? 60)),
};
