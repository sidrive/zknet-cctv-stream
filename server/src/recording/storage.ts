import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { db, newId } from '../db.js'

export interface StorageRow {
  id: string
  name: string
  path: string
  max_used_pct: number
  enabled: number
}

/**
 * File penanda di akar penyimpanan. Isinya ID penyimpanan, sehingga folder mount yang KOSONG
 * (HDD gagal terpasang) tidak pernah disangka HDD-nya. Di LXC ini satu-satunya tanda yang
 * bisa dipercaya: bind mount tetap ada walau HDD di host tidak ter-mount.
 */
export const MARKER = '.zknet-storage.json'

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function assertAllowed(real: string) {
  if (!config.recordRoots.length) throw new Error('RECORD_ROOTS di .env belum diisi')
  const ok = config.recordRoots.some((r) => {
    try { return inside(real, fs.realpathSync(r)) } catch { return false }
  })
  if (!ok) throw new Error(`Folder di luar RECORD_ROOTS (${config.recordRoots.join(', ')})`)
}

export function getStorage(idOrName: string): StorageRow | undefined {
  return db.prepare('SELECT * FROM storages WHERE id = ? OR name = ?').get(idOrName, idOrName) as StorageRow | undefined
}
export const listStorages = () => db.prepare('SELECT * FROM storages ORDER BY name').all() as StorageRow[]

/** Mendaftarkan penyimpanan dan menulis file penandanya. Hanya di sini penanda dibuat. */
export function addStorage(o: { name: string; dir: string; maxUsedPct?: number; allowSystemDisk?: boolean }): StorageRow {
  const maxUsedPct = o.maxUsedPct ?? 90
  if (!o.name.trim()) throw new Error('Nama penyimpanan wajib diisi')
  if (!Number.isInteger(maxUsedPct) || maxUsedPct < 10 || maxUsedPct > 98) throw new Error('Batas penuh harus 10-98 persen')
  if (!path.isAbsolute(o.dir)) throw new Error('Path harus absolut, mis. /mnt/cctv-hdd1')
  if (!fs.existsSync(o.dir)) throw new Error('Folder tidak ditemukan')
  const real = fs.realpathSync(o.dir)
  if (!fs.statSync(real).isDirectory()) throw new Error('Path bukan folder')
  // '%' dibaca ffmpeg sebagai pola nama file.
  if (real.includes('%')) throw new Error('Path tidak boleh mengandung tanda persen')
  assertAllowed(real)
  if (!o.allowSystemDisk && fs.statSync(real).dev === fs.statSync('/').dev) {
    throw new Error('Folder ini berada di disk sistem, kemungkinan HDD belum ter-mount. Pasang HDD dulu, atau pakai --allow-system-disk untuk uji coba')
  }
  const markerFile = path.join(real, MARKER)
  if (fs.existsSync(markerFile)) throw new Error('Folder ini sudah terdaftar sebagai penyimpanan (ada file penanda)')
  for (const s of listStorages()) {
    if (s.name === o.name.trim()) throw new Error('Nama penyimpanan sudah dipakai')
    if (inside(real, s.path) || inside(s.path, real)) throw new Error(`Folder bertumpuk dengan penyimpanan "${s.name}"`)
  }
  const id = newId()
  fs.writeFileSync(markerFile, JSON.stringify({ id, name: o.name.trim() }) + '\n', { flag: 'wx' })
  try {
    db.prepare('INSERT INTO storages(id,name,path,max_used_pct) VALUES(?,?,?,?)').run(id, o.name.trim(), real, maxUsedPct)
  } catch (e) {
    fs.rmSync(markerFile, { force: true })
    throw e
  }
  return getStorage(id)!
}

/** null = siap ditulisi. Selain itu berisi alasan mengapa tidak boleh ditulisi. */
export function storageProblem(s: StorageRow): string | null {
  if (!s.enabled) return 'Penyimpanan dinonaktifkan'
  try {
    assertAllowed(fs.realpathSync(s.path))
    const marker = JSON.parse(fs.readFileSync(path.join(s.path, MARKER), 'utf8')) as { id?: string }
    if (marker.id !== s.id) return 'File penanda milik penyimpanan lain'
    fs.accessSync(s.path, fs.constants.W_OK)
    return null
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code === 'ENOENT') return 'HDD tidak terpasang (file penanda tidak ditemukan)'
    if (err.code === 'EROFS' || err.code === 'EACCES') return 'Penyimpanan tidak bisa ditulisi (read-only atau izin folder)'
    return err.message
  }
}

export interface Usage { total: number; used: number; free: number; pct: number }
export function storageUsage(s: StorageRow): Usage {
  const f = fs.statfsSync(s.path)
  const total = f.blocks * f.bsize
  const free = f.bavail * f.bsize
  const used = total - free
  return { total, used, free, pct: total ? (used / total) * 100 : 100 }
}
