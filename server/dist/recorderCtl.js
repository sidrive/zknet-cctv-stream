/** Pengaturan perekam dari terminal, sampai panel admin (Tahap 2) tersedia. */
import { parseArgs } from 'node:util';
import { db, getSetting } from './db.js';
import { config } from './config.js';
import { addStorage, getStorage, listStorages, storageProblem, storageUsage } from './recording/storage.js';
const HELP = `Perintah:
  storage add <nama> <folder> [--max-pct 90] [--allow-system-disk]
  storage list
  cameras [kata]                                    cari ID kamera
  on <kamera> --storage <nama> [--days 14] [--max-gb N]
  off <kamera>
  status
  list <kamera> [--limit 20]                        rekaman terbaru
<kamera> boleh ID atau nama persis.`;
const { values: o, positionals: [cmd, a, b, c] } = parseArgs({
    allowPositionals: true,
    options: {
        'max-pct': { type: 'string' }, 'allow-system-disk': { type: 'boolean' }, storage: { type: 'string' },
        days: { type: 'string' }, 'max-gb': { type: 'string' }, limit: { type: 'string' },
    },
});
const gb = (n) => (n / 1e9).toFixed(1) + ' GB';
// Samakan dengan jam pada nama file; shell di LXC biasanya UTC.
const timeZone = process.env.TZ || 'Asia/Jakarta';
const at = (ms) => (ms ? new Date(ms).toLocaleString('id-ID', { timeZone }) : '-');
function num(v, name, min, max, integer = true) {
    if (v === undefined)
        return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
        throw new Error(`${name} harus angka ${min}-${max}`);
    return n;
}
function camera(key) {
    if (!key)
        throw new Error('Sebutkan ID atau nama kamera');
    const rows = db.prepare('SELECT id, name, source_type, enabled FROM cameras WHERE id = ? OR name = ?').all(key, key);
    if (!rows.length)
        throw new Error(`Kamera "${key}" tidak ditemukan`);
    if (rows.length > 1)
        throw new Error(`Ada ${rows.length} kamera bernama "${key}", pakai ID: ${rows.map((r) => r.id).join(', ')}`);
    return rows[0];
}
function main() {
    if (cmd === 'storage' && a === 'add') {
        if (!b || !c)
            throw new Error('Pemakaian: storage add <nama> <folder>');
        const s = addStorage({ name: b, dir: c, maxUsedPct: num(o['max-pct'], '--max-pct', 10, 98), allowSystemDisk: o['allow-system-disk'] });
        return console.log(`Penyimpanan "${s.name}" terdaftar di ${s.path}`);
    }
    if (cmd === 'storage' && a === 'list') {
        for (const s of listStorages()) {
            const bad = storageProblem(s);
            const u = bad ? null : storageUsage(s);
            console.log(`${s.name}  ${s.path}  ${u ? `terpakai ${u.pct.toFixed(0)}% dari ${gb(u.total)}, batas ${s.max_used_pct}%` : 'BERMASALAH: ' + bad}`);
        }
        return;
    }
    if (cmd === 'cameras') {
        const rows = db.prepare("SELECT id, name, source_type FROM cameras WHERE name LIKE '%' || ? || '%' ORDER BY name").all(a ?? '');
        for (const r of rows)
            console.log(`${r.id}  ${r.source_type}  ${r.name}`);
        return;
    }
    if (cmd === 'on') {
        const cam = camera(a);
        if (cam.source_type !== 'rtsp' && cam.source_type !== 'hls')
            throw new Error(`Sumber ${cam.source_type} belum bisa direkam (hanya RTSP dan HLS)`);
        const s = o.storage ? getStorage(o.storage) : undefined;
        if (!s)
            throw new Error('--storage wajib diisi dengan nama penyimpanan yang terdaftar');
        db.prepare(`INSERT INTO camera_recording(camera_id,enabled,mode,storage_id,retention_days,max_gb) VALUES(?,1,'direct',?,?,?)
      ON CONFLICT(camera_id) DO UPDATE SET enabled=1, storage_id=excluded.storage_id, retention_days=excluded.retention_days, max_gb=excluded.max_gb`)
            .run(cam.id, s.id, num(o.days, '--days', 1, 3650) ?? 14, num(o['max-gb'], '--max-gb', 0.1, 1e6, false) ?? null);
        return console.log(`Backup "${cam.name}" ON ke ${s.name}${cam.enabled ? '' : ' (kamera sedang nonaktif, belum akan merekam)'}`);
    }
    if (cmd === 'off') {
        const cam = camera(a);
        db.prepare('UPDATE camera_recording SET enabled = 0 WHERE camera_id = ?').run(cam.id);
        return console.log(`Backup "${cam.name}" OFF. Rekaman lama tetap disimpan sampai masa simpannya habis.`);
    }
    if (cmd === 'status') {
        const beat = Number(getSetting('recorder_heartbeat')) || 0;
        const alive = Date.now() - beat < (config.recordCleanupSeconds + config.recordTickSeconds) * 1000 + 30000;
        console.log(`Perekam: ${alive ? 'berjalan' : 'TIDAK BERJALAN'} (terakhir terlihat ${at(beat)})`);
        const rows = db.prepare(`SELECT c.name, r.enabled, r.retention_days, s.name storage, t.state, t.message, t.codec, t.last_segment_at,
      (SELECT COUNT(*) FROM recordings x WHERE x.camera_id = c.id) files,
      (SELECT COALESCE(SUM(bytes),0) FROM recordings x WHERE x.camera_id = c.id) bytes
      FROM camera_recording r JOIN cameras c ON c.id = r.camera_id JOIN storages s ON s.id = r.storage_id
      LEFT JOIN recorder_status t ON t.camera_id = c.id ORDER BY c.name`).all();
        for (const r of rows) {
            console.log(`${r.enabled ? 'ON ' : 'OFF'} ${r.name}: ${alive ? r.state ?? 'menunggu' : 'tidak diketahui'}${r.message ? ` (${r.message})` : ''}` +
                `\n    ${r.storage}, simpan ${r.retention_days} hari, ${r.codec ?? '-'}, ${r.files} file ${gb(r.bytes)}, segmen terakhir ${at(r.last_segment_at)}`);
        }
        return;
    }
    if (cmd === 'list') {
        const cam = camera(a);
        const rows = db.prepare(`SELECT r.*, s.path FROM recordings r JOIN storages s ON s.id = r.storage_id WHERE camera_id = ?
      ORDER BY started_at DESC LIMIT ?`).all(cam.id, num(o.limit, '--limit', 1, 10000) ?? 20);
        for (const r of rows)
            console.log(`${at(r.started_at)}  ${((r.ended_at - r.started_at) / 1000).toFixed(0)} dtk  ${(r.bytes / 1e6).toFixed(1)} MB  ${r.status}  ${r.path}/${r.rel_path}`);
        return;
    }
    console.log(HELP);
    if (cmd)
        process.exitCode = 1;
}
try {
    main();
}
catch (e) {
    console.error(e.message);
    process.exitCode = 1;
}
