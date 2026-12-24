import fs from 'node:fs'
import path from 'node:path'
import { db } from '../db.js'
import { listStorages, storageProblem, storageUsage, type StorageRow, type Usage } from './storage.js'

interface Rec { id: string; rel_path: string; bytes: number }

/** Baris indeks baru dihapus setelah file-nya benar-benar tidak ada. */
function removeRecording(s: StorageRow, r: Rec): boolean {
  try {
    fs.unlinkSync(path.join(s.path, r.rel_path))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`gagal menghapus ${r.rel_path}: ${(e as Error).message}`)
      return false
    }
    // ENOENT hanya berarti "sudah terhapus" bila HDD-nya memang masih terpasang.
    if (storageProblem(s)) return false
  }
  db.prepare('DELETE FROM recordings WHERE id = ?').run(r.id)
  try { fs.rmdirSync(path.dirname(path.join(s.path, r.rel_path))) } catch { /* folder hari belum kosong */ }
  return true
}

/**
 * Tiga aturan, semuanya melewati rekaman terkunci:
 *  1. lebih tua dari masa simpan kamera;
 *  2. total kamera melebihi max_gb;
 *  3. penyimpanan melewati batas penuh: hapus yang paling lama, kamera mana pun.
 * Penyimpanan yang tidak siap dilewati, supaya indeks tidak hilang saat HDD terlepas.
 * Mengembalikan ID penyimpanan yang tetap penuh walau tidak ada lagi yang boleh dihapus.
 */
export function cleanup(now = Date.now(), usageOf: (s: StorageRow) => Usage = storageUsage): Set<string> {
  const full = new Set<string>()
  for (const s of listStorages()) {
    if (storageProblem(s)) continue
    const cams = db.prepare('SELECT camera_id, retention_days, max_gb FROM camera_recording').all() as
      { camera_id: string; retention_days: number; max_gb: number | null }[]
    for (const c of cams) {
      const old = db.prepare(`SELECT id, rel_path, bytes FROM recordings
        WHERE storage_id = ? AND camera_id = ? AND locked = 0 AND ended_at < ? ORDER BY started_at`)
        .all(s.id, c.camera_id, now - c.retention_days * 86400_000) as Rec[]
      for (const r of old) removeRecording(s, r)
      if (c.max_gb) {
        const total = (db.prepare('SELECT COALESCE(SUM(bytes),0) n FROM recordings WHERE camera_id = ?').get(c.camera_id) as { n: number }).n
        freeUp(s, total - c.max_gb * 1e9, c.camera_id)
      }
    }
    const u = usageOf(s)
    if (u.pct < s.max_used_pct) continue
    // Turunkan 1 persen di bawah batas supaya tidak menghapus satu file tiap putaran.
    const need = u.used - (u.total * (s.max_used_pct - 1)) / 100
    if (freeUp(s, need) < need) full.add(s.id)
  }
  return full
}

function freeUp(s: StorageRow, need: number, cameraId?: string): number {
  let freed = 0
  while (freed < need) {
    const rows = (cameraId
      ? db.prepare('SELECT id, rel_path, bytes FROM recordings WHERE storage_id = ? AND camera_id = ? AND locked = 0 ORDER BY started_at LIMIT 50').all(s.id, cameraId)
      : db.prepare('SELECT id, rel_path, bytes FROM recordings WHERE storage_id = ? AND locked = 0 ORDER BY started_at LIMIT 50').all(s.id)) as Rec[]
    if (!rows.length) break
    for (const r of rows) {
      if (freed >= need) break
      if (!removeRecording(s, r)) return freed
      freed += r.bytes
    }
  }
  return freed
}
