import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { db, newId } from '../db.js'
import type { StorageRow } from './storage.js'

/**
 * Tata letak: <penyimpanan>/<id kamera>/<YYYYMMDD>/<YYYYMMDD-HHMMSS>.mp4 (jam lokal server).
 * Nama file memuat tanggal lengkap, jadi waktu mulai bisa dibaca ulang tanpa database.
 */
const NAME = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.mp4$/

const p2 = (n: number) => String(n).padStart(2, '0')
export const dayName = (d: Date) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`

export function startOf(file: string): number | null {
  const m = NAME.exec(file)
  if (!m) return null
  const [, y, mo, d, h, mi, s] = m.map(Number)
  return new Date(y, mo - 1, d, h, mi, s).getTime()
}

export const relPathOf = (cameraId: string, file: string) => path.join(cameraId, file.slice(0, 8), file)

/** Samarkan kredensial sebelum masuk log atau database. */
export const redact = (s: string) =>
  s.replace(/(\w+:\/\/)\S*@/g, '$1***@').replace(/((?:user(?:name)?|pass(?:word|wd)?|pwd|token|auth)=)[^&\s_]+/gi, '$1***')

const insert = db.prepare(`INSERT OR IGNORE INTO recordings
  (id,camera_id,camera_name,storage_id,rel_path,started_at,ended_at,bytes,codec,status) VALUES(?,?,?,?,?,?,?,?,?,?)`)

export function indexSegment(o: {
  cameraId: string; cameraName: string; storage: StorageRow; file: string
  seconds: number; codec: string | null; status?: 'ok' | 'recovered' | 'corrupt'
}): boolean {
  const start = startOf(o.file)
  if (start === null) return false
  const rel = relPathOf(o.cameraId, o.file)
  const bytes = fs.statSync(path.join(o.storage.path, rel)).size
  return insert.run(newId(), o.cameraId, o.cameraName, o.storage.id, rel, start,
    Math.round(start + o.seconds * 1000), bytes, o.codec, o.status ?? 'ok').changes > 0
}

/** Hanya dijalankan pada argumen terpisah (tanpa shell). */
export function ffprobe(input: string, extra: string[] = [], timeoutMs = 15000): Promise<{ codec: string | null; seconds: number }> {
  return new Promise((resolve, reject) => {
    execFile(config.ffprobePath, ['-v', 'error', ...extra, '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', input],
    { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const why = err.killed ? 'tidak menjawab (timeout)' : redact(stderr).trim().split('\n').pop() || redact(err.message)
        return reject(new Error(why.slice(-300)))
      }
      try {
        const j = JSON.parse(stdout) as { streams?: { codec_name?: string }[]; format?: { duration?: string } }
        resolve({ codec: j.streams?.[0]?.codec_name ?? null, seconds: Number(j.format?.duration) || 0 })
      } catch (e) { reject(e as Error) }
    })
  })
}

/**
 * Memasukkan file yang ada di disk tetapi belum ada di indeks: sisa listrik padam, ffmpeg mati paksa,
 * atau HDD terlepas. File yang tak terbaca tetap dicatat (corrupt) supaya ikut dibersihkan saat waktunya.
 * HANYA panggil saat tidak ada ffmpeg yang menulis kamera ini.
 */
export async function recoverCamera(storage: StorageRow, cameraId: string, cameraName: string): Promise<number> {
  const base = path.join(storage.path, cameraId)
  let days: string[]
  try { days = fs.readdirSync(base).filter((d) => /^\d{8}$/.test(d)) } catch { return 0 }
  const known = new Set((db.prepare('SELECT rel_path FROM recordings WHERE storage_id = ? AND camera_id = ?')
    .all(storage.id, cameraId) as { rel_path: string }[]).map((r) => r.rel_path))
  let n = 0
  for (const day of days) {
    let files: string[]
    try { files = fs.readdirSync(path.join(base, day)) } catch { continue }
    for (const file of files) {
      if (!NAME.test(file) || known.has(relPathOf(cameraId, file))) continue
      const full = path.join(base, day, file)
      try {
        if (fs.statSync(full).size === 0) { fs.unlinkSync(full); continue }
        const info = await ffprobe(full).catch(() => null)
        const ok = !!info?.codec && info.seconds > 0
        if (indexSegment({ cameraId, cameraName, storage, file, seconds: info?.seconds ?? 0, codec: info?.codec ?? null, status: ok ? 'recovered' : 'corrupt' })) n++
      } catch { /* file hilang di tengah jalan (HDD dicabut); dicoba lagi pada pemulihan berikutnya */ }
    }
  }
  return n
}
