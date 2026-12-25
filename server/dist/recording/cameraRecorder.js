import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { config } from '../config.js';
import { db } from '../db.js';
import { dayName, ffprobe, indexSegment, recoverCamera, redact } from './segments.js';
import { storageProblem } from './storage.js';
const saveStatus = db.prepare(`INSERT INTO recorder_status(camera_id,state,message,codec,updated_at) VALUES(?,?,?,?,?)
  ON CONFLICT(camera_id) DO UPDATE SET state=excluded.state, message=excluded.message,
  codec=COALESCE(excluded.codec, codec), updated_at=excluded.updated_at`);
const saveSegmentTime = db.prepare('UPDATE recorder_status SET last_segment_at = ? WHERE camera_id = ?');
const BACKOFF_MIN = 2000;
const BACKOFF_MAX = 60000;
export function recordArgs(sourceUrl, codec, camDir) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (/^rtsps?:/i.test(sourceUrl))
        args.push('-rtsp_transport', 'tcp');
    args.push('-i', sourceUrl, '-map', '0:v:0', '-an', '-c:v', 'copy');
    if (codec === 'hevc')
        args.push('-tag:v', 'hvc1'); // perlu agar bisa diputar Safari/iOS
    args.push('-f', 'segment', '-segment_time', String(config.recordSegmentSeconds), '-segment_atclocktime', '1', '-reset_timestamps', '1', '-segment_format', 'mp4', 
    // Fragmented MP4: file yang terputus (listrik padam) tetap bisa dibaca sampai fragmen terakhir.
    '-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof', '-segment_list', 'pipe:1', '-segment_list_type', 'csv', '-strftime', '1', path.join(camDir, '%Y%m%d', '%Y%m%d-%H%M%S.mp4'));
    return args;
}
/** Menjaga satu kamera tetap merekam: sambung ulang, deteksi macet, dan berhenti saat penyimpanan bermasalah. */
export class CameraRecorder {
    job;
    storageFull;
    proc = null;
    stopping = false;
    backoff = BACKOFF_MIN;
    wake = null;
    loop;
    lastState = '';
    codec = null;
    constructor(job, storageFull) {
        this.job = job;
        this.storageFull = storageFull;
        this.loop = this.run().catch((e) => {
            this.setState('error', redact(e.message));
            console.error(`[${job.cameraName}] perekam berhenti: ${redact(e.message)}`);
        });
    }
    get camDir() { return path.join(this.job.storage.path, this.job.cameraId); }
    setState(state, message = '') {
        const key = state + message;
        if (key === this.lastState)
            return;
        this.lastState = key;
        saveStatus.run(this.job.cameraId, state, message, this.codec, Date.now());
        console.log(`[${this.job.cameraName}] ${state}${message ? ': ' + message : ''}`);
    }
    sleep(ms) {
        if (this.stopping)
            return Promise.resolve();
        return new Promise((resolve) => {
            const t = setTimeout(done, ms);
            const self = this;
            function done() { clearTimeout(t); self.wake = null; resolve(); }
            this.wake = done;
        });
    }
    problem() {
        return storageProblem(this.job.storage) ?? (this.storageFull() ? 'Penyimpanan penuh dan tidak ada rekaman yang boleh dihapus' : null);
    }
    /** Folder hari ini dan besok disiapkan lebih dulu karena ffmpeg tidak membuat folder. */
    prepareDirs() {
        const now = new Date();
        const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        for (const d of [now, tomorrow])
            fs.mkdirSync(path.join(this.camDir, dayName(d)), { recursive: true });
    }
    async run() {
        const { cameraId, cameraName, storage, sourceUrl } = this.job;
        while (!this.stopping) {
            const bad = this.problem();
            if (bad) {
                this.setState('storage_error', bad);
                await this.sleep(config.recordTickSeconds * 1000);
                continue;
            }
            let why;
            const began = Date.now();
            try {
                const n = await recoverCamera(storage, cameraId, cameraName);
                if (n)
                    console.log(`[${cameraName}] ${n} file yang belum terindeks dipulihkan`);
                if (this.lastState === '')
                    this.setState('connecting');
                // Dicek tiap sesi, bukan disimpan: codec bisa diubah dari aplikasi kamera kapan saja.
                const src = await ffprobe(sourceUrl, /^rtsps?:/i.test(sourceUrl) ? ['-rtsp_transport', 'tcp'] : []);
                this.codec = src.codec;
                if (src.codec !== 'h264' && src.codec !== 'hevc')
                    throw new Error(`Codec ${src.codec ?? 'tidak dikenal'} belum didukung (hanya H.264/H.265)`);
                if (this.stopping)
                    break;
                why = await this.session(src.codec);
            }
            catch (e) {
                why = redact(e.message);
            }
            if (this.stopping)
                break;
            const nowBad = this.problem();
            if (nowBad)
                continue;
            if (Date.now() - began > 60000)
                this.backoff = BACKOFF_MIN;
            this.setState('reconnecting', why);
            await this.sleep(this.backoff);
            this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX);
        }
        // Jaring pengaman: segmen terakhir yang tidak sempat dilaporkan ffmpeg tetap masuk indeks.
        if (!storageProblem(storage))
            await recoverCamera(storage, cameraId, cameraName);
        this.setState('stopped');
    }
    /** Satu masa hidup ffmpeg. Selesai dengan alasan berhentinya. */
    session(codec) {
        const { cameraId, cameraName, storage, sourceUrl } = this.job;
        this.prepareDirs();
        const proc = spawn(config.ffmpegPath, recordArgs(sourceUrl, codec, this.camDir), { stdio: ['ignore', 'pipe', 'pipe'] });
        this.proc = proc;
        let reason = '';
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
        // ffmpeg menulis satu baris CSV setiap kali sebuah segmen SELESAI ditulis.
        createInterface({ input: proc.stdout }).on('line', (line) => {
            const m = /^([\d-]+\.mp4),([\d.]+),([\d.]+)$/.exec(line.trim());
            if (!m)
                return;
            try {
                indexSegment({ cameraId, cameraName, storage, file: m[1], seconds: Number(m[3]) - Number(m[2]), codec });
                saveSegmentTime.run(Date.now(), cameraId);
            }
            catch (e) {
                // Tidak fatal: file yang belum terindeks dipungut recoverCamera() pada sesi berikutnya.
                console.error(`[${cameraName}] gagal mengindeks ${m[1]}: ${e.message}`);
            }
        });
        let seen = '';
        let lastGrowth = Date.now();
        const watch = setInterval(() => {
            const bad = this.problem();
            if (bad) {
                reason = bad;
                return this.kill();
            }
            try {
                this.prepareDirs();
            }
            catch { /* ditangani pemeriksaan penyimpanan berikutnya */ }
            const cur = this.growthMark();
            if (cur && cur !== seen) {
                seen = cur;
                lastGrowth = Date.now();
                this.setState('recording');
            }
            else if (Date.now() - lastGrowth > config.recordStallSeconds * 1000) {
                reason = `Tidak ada data video selama ${config.recordStallSeconds} detik`;
                this.kill();
            }
        }, config.recordTickSeconds * 1000);
        const before = this.growthMark();
        seen = before;
        return new Promise((resolve) => {
            const finish = (why) => {
                clearInterval(watch);
                this.proc = null;
                resolve(reason || why);
            };
            proc.once('error', (e) => finish(`ffmpeg gagal dijalankan: ${e.message}`));
            // 'close' (bukan 'exit') menjamin baris segmen terakhir di stdout sudah terbaca.
            proc.once('close', (code) => finish(redact(stderr).trim().split('\n').pop()?.slice(-300) || `Koneksi kamera terputus (kode ${code})`));
        });
    }
    /** Nama + ukuran file terbaru; berubah selama ffmpeg masih menulis. */
    growthMark() {
        const now = new Date();
        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        for (const d of [now, yesterday]) {
            try {
                const dir = path.join(this.camDir, dayName(d));
                const last = fs.readdirSync(dir).sort().pop();
                if (last)
                    return `${last}:${fs.statSync(path.join(dir, last)).size}`;
            }
            catch { /* folder belum ada */ }
        }
        return '';
    }
    kill() {
        const p = this.proc;
        if (!p)
            return;
        p.kill('SIGTERM'); // beri kesempatan menutup segmen terakhir
        setTimeout(() => { if (p.exitCode === null && p.signalCode === null)
            p.kill('SIGKILL'); }, 4000).unref();
    }
    async stop() {
        this.stopping = true;
        this.kill();
        this.wake?.();
        await this.loop;
    }
}
