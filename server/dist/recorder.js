/**
 * Proses perekam (PM2: zknet-recorder). Terpisah dari server web supaya update/restart web tidak
 * memutus rekaman. Komunikasi dengan web hanya lewat database; tidak membuka port.
 */
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, setSetting } from './db.js';
import { CameraRecorder } from './recording/cameraRecorder.js';
import { cleanup } from './recording/cleanup.js';
import { getStorage, listStorages } from './recording/storage.js';
const RECORDABLE = new Set(['rtsp', 'hls']);
/** Dua perekam pada database yang sama akan merekam ganda. Abstract socket otomatis lepas saat proses mati. */
async function singleInstance() {
    if (process.platform !== 'linux')
        return;
    const key = crypto.createHash('sha1').update(fs.realpathSync(config.dataDir)).digest('hex').slice(0, 16);
    const lock = net.createServer();
    await new Promise((resolve, reject) => {
        lock.once('error', reject);
        lock.listen(`\0zknet-recorder-${key}`, resolve);
    }).catch(() => {
        console.error('Perekam lain sudah berjalan untuk DATA_DIR ini.');
        process.exit(1);
    });
    lock.unref();
}
/**
 * Bila perekam mati paksa (mis. kehabisan RAM), ffmpeg-nya bisa tertinggal dan terus merekam.
 * Karena kunci instans sudah dipegang, ffmpeg yang menulis ke penyimpanan kita pasti yatim.
 */
async function killOrphans() {
    if (process.platform !== 'linux')
        return;
    const roots = listStorages().map((s) => s.path + '/');
    const find = () => fs.readdirSync('/proc').filter((pid) => {
        if (!/^\d+$/.test(pid))
            return false;
        try {
            const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
            const out = argv[argv.length - 1] ?? '';
            return argv.includes('-segment_list') && roots.some((r) => out.startsWith(r));
        }
        catch {
            return false;
        }
    }).map(Number);
    const signal = (sig) => { for (const pid of find())
        try {
            process.kill(pid, sig);
        }
        catch { /* sudah mati */ } };
    const n = find().length;
    if (!n)
        return;
    console.log(`menghentikan ${n} ffmpeg sisa proses sebelumnya`);
    signal('SIGTERM');
    for (let i = 0; i < 20 && find().length; i++)
        await new Promise((r) => setTimeout(r, 200));
    signal('SIGKILL');
}
const running = new Map();
let full = new Set();
function wantedJobs() {
    const rows = db.prepare(`SELECT c.id, c.name, c.source_url, c.source_type, r.mode, r.storage_id
    FROM camera_recording r JOIN cameras c ON c.id = r.camera_id
    WHERE r.enabled = 1 AND c.enabled = 1`).all();
    const jobs = [];
    for (const r of rows) {
        const storage = getStorage(r.storage_id);
        if (!storage || r.mode !== 'direct' || !RECORDABLE.has(r.source_type))
            continue;
        jobs.push({ cameraId: r.id, cameraName: r.name, sourceUrl: r.source_url, storage });
    }
    return jobs;
}
const keyOf = (j) => JSON.stringify([j.cameraName, j.sourceUrl, j.storage.id, j.storage.path, j.storage.enabled]);
/** Samakan perekam yang berjalan dengan pengaturan di database. */
async function reconcile() {
    const jobs = new Map(wantedJobs().map((j) => [j.cameraId, j]));
    await Promise.all([...running].map(async ([id, cur]) => {
        const want = jobs.get(id);
        if (want && keyOf(want) === cur.key)
            return;
        await cur.rec.stop();
        running.delete(id);
    }));
    if (shuttingDown)
        return;
    for (const [id, job] of jobs) {
        if (!running.has(id))
            running.set(id, { key: keyOf(job), rec: new CameraRecorder(job, () => full.has(job.storage.id)) });
    }
}
let shuttingDown = false;
let lastCleanup = 0;
async function tick() {
    if (Date.now() - lastCleanup >= config.recordCleanupSeconds * 1000) {
        lastCleanup = Date.now();
        full = cleanup();
        setSetting('recorder_heartbeat', String(lastCleanup));
    }
    await reconcile();
}
async function shutdown() {
    if (shuttingDown)
        return;
    shuttingDown = true;
    setTimeout(() => process.exit(1), 8000).unref();
    await Promise.all([...running.values()].map((r) => r.rec.stop()));
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
await singleInstance();
await killOrphans();
console.log(`perekam berjalan, segmen ${config.recordSegmentSeconds} detik, zona waktu ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
while (!shuttingDown) {
    try {
        await tick();
    }
    catch (e) {
        console.error('tick gagal:', e.message);
    }
    await new Promise((r) => setTimeout(r, config.recordTickSeconds * 1000));
}
