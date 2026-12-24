/** Tes perekam NVR. Sumber: HLS live lokal buatan ffmpeg, jadi tidak butuh kamera maupun MediaMTX. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zk-rec-')))
const roots = path.join(tmp, 'mnt')
fs.mkdirSync(roots)
// config.ts membaca env saat di-import, jadi env diisi dulu lalu modul di-import dinamis.
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'data'), RECORD_ROOTS: roots, RECORD_SEGMENT_SECONDS: '3',
  RECORD_TICK_SECONDS: '0.5', RECORD_STALL_SECONDS: '8', RECORD_CLEANUP_SECONDS: '1',
})
const { db } = await import('./db.js')
const st = await import('./recording/storage.js')
const { cleanup } = await import('./recording/cleanup.js')
const seg = await import('./recording/segments.js')
const { recordArgs } = await import('./recording/cameraRecorder.js')

const procs: ChildProcess[] = []
let web: http.Server | undefined
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(what: string, f: () => boolean, ms = 25000) {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) throw new Error('timeout: ' + what)
    await wait(200)
  }
}
const mk = (n: string) => { const d = path.join(roots, n); fs.mkdirSync(d); return d }
const newStorage = (n: string) => st.addStorage({ name: n, dir: mk(n), allowSystemDisk: true })
function newCamera(id: string, url = 'rtsp://x/y') {
  db.prepare("INSERT INTO cameras(id,name,source_type,source_url) VALUES(?,?,'hls',?)").run(id, 'Kamera ' + id, url)
}
const setRec = (cam: string, storage: string, enabled: number, days = 14, maxGb: number | null = null) =>
  db.prepare('INSERT OR REPLACE INTO camera_recording(camera_id,enabled,storage_id,retention_days,max_gb) VALUES(?,?,?,?,?)').run(cam, enabled, storage, days, maxGb)
function fakeRec(s: { id: string; path: string }, cam: string, start: number, bytes = 1000, locked = 0) {
  const rel = `${cam}/20260101/${start}.mp4`
  fs.mkdirSync(path.join(s.path, cam, '20260101'), { recursive: true })
  fs.writeFileSync(path.join(s.path, rel), Buffer.alloc(bytes))
  db.prepare('INSERT INTO recordings(id,camera_id,camera_name,storage_id,rel_path,started_at,ended_at,bytes,locked) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(rel, cam, cam, s.id, rel, start, start + 1000, bytes, locked)
  return { exists: () => fs.existsSync(path.join(s.path, rel)), indexed: () => !!db.prepare('SELECT 1 FROM recordings WHERE id=?').get(rel) }
}
const noPressure = () => ({ total: 100, used: 1, free: 99, pct: 1 })

before(async () => {
  if (!hasFfmpeg) return
  const hls = path.join(tmp, 'hls')
  fs.mkdirSync(hls)
  procs.push(spawn('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-g', '10', '-pix_fmt', 'yuv420p', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '4', '-hls_flags', 'delete_segments', path.join(hls, 'i.m3u8')], { stdio: 'ignore' }))
  web = http.createServer((req, res) => {
    const f = path.join(hls, path.basename(req.url ?? ''))
    fs.readFile(f, (e, b) => (e ? res.writeHead(404).end() : res.end(b)))
  }).listen(0)
  await until('sumber HLS', () => fs.existsSync(path.join(hls, 'i.m3u8')))
})
after(async () => {
  for (const p of procs) p.kill('SIGKILL')
  web?.closeAllConnections()
  web?.close()
  await wait(300)
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('penyimpanan: hanya di dalam RECORD_ROOTS, bukan disk sistem, tidak bertumpuk', () => {
  assert.throws(() => st.addStorage({ name: 'etc', dir: '/etc' }), /RECORD_ROOTS/)
  fs.symlinkSync('/etc', path.join(roots, 'link'))
  assert.throws(() => st.addStorage({ name: 'link', dir: path.join(roots, 'link') }), /RECORD_ROOTS/)
  const dir = mk('dasar')
  if (fs.statSync(dir).dev === fs.statSync('/').dev) assert.throws(() => st.addStorage({ name: 'dasar', dir }), /disk sistem/)
  st.addStorage({ name: 'dasar', dir, allowSystemDisk: true })
  fs.mkdirSync(path.join(dir, 'dalam'))
  assert.throws(() => st.addStorage({ name: 'dalam', dir: path.join(dir, 'dalam'), allowSystemDisk: true }), /bertumpuk/)
})

test('penyimpanan: folder kosong atau HDD lain tidak dianggap HDD yang benar', () => {
  const s = newStorage('penanda')
  assert.equal(st.storageProblem(s), null)
  fs.rmSync(path.join(s.path, st.MARKER))
  assert.match(st.storageProblem(s)!, /tidak terpasang/)
  fs.writeFileSync(path.join(s.path, st.MARKER), '{"id":"lain"}')
  assert.match(st.storageProblem(s)!, /penyimpanan lain/)
})

test('hapus otomatis: masa simpan per kamera, rekaman terkunci aman', () => {
  const s = newStorage('umur')
  newCamera('u7'); newCamera('u30')
  setRec('u7', s.id, 1, 7); setRec('u30', s.id, 1, 30)
  const now = Date.now(), d = 86400_000
  const a = fakeRec(s, 'u7', now - 10 * d), b = fakeRec(s, 'u30', now - 10 * d + 1), c = fakeRec(s, 'u7', now - 9 * d, 1000, 1), e = fakeRec(s, 'u7', now - d)
  cleanup(now, noPressure)
  assert.deepEqual([a, b, c, e].map((r) => [r.exists(), r.indexed()]), [[false, false], [true, true], [true, true], [true, true]])
})

test('hapus otomatis: batas GB per kamera membuang yang terlama', () => {
  const s = newStorage('gb')
  newCamera('g1')
  setRec('g1', s.id, 1, 30, 2500 / 1e9)
  const now = Date.now()
  const r = [4, 3, 2, 1].map((h) => fakeRec(s, 'g1', now - h * 3600_000))
  cleanup(now, noPressure)
  assert.deepEqual(r.map((x) => x.exists()), [false, false, true, true])
})

test('HDD penuh: buang terlama seperlunya; bila sisanya terkunci, laporkan penuh', () => {
  const s = newStorage('penuh')
  newCamera('p1'); newCamera('p2')
  setRec('p1', s.id, 1); setRec('p2', s.id, 1)
  const now = Date.now()
  const old = fakeRec(s, 'p1', now - 5000), lock = fakeRec(s, 'p2', now - 4000, 1000, 1), fresh = fakeRec(s, 'p2', now - 3000)
  const usage = (used: number) => (x: { id: string }) => (x.id === s.id ? { total: 100_000, used, free: 100_000 - used, pct: used / 1000 } : noPressure())
  assert.equal(cleanup(now, usage(90_000)).size, 0) // perlu 1000 byte: satu file saja
  assert.deepEqual([old.exists(), lock.exists(), fresh.exists()], [false, true, true])
  assert.ok(cleanup(now, usage(99_000)).has(s.id))
  assert.ok(lock.exists())
})

test('HDD terlepas: indeks rekaman tidak ikut terhapus', () => {
  const s = newStorage('lepas')
  newCamera('l1')
  setRec('l1', s.id, 1, 1)
  const r = fakeRec(s, 'l1', Date.now() - 5 * 86400_000)
  fs.renameSync(s.path, s.path + '-dicabut')
  fs.mkdirSync(s.path)
  cleanup(Date.now(), noPressure)
  assert.ok(r.indexed())
})

test('menghapus kamera tidak menghapus rekamannya', () => {
  const s = newStorage('hapus')
  newCamera('h1')
  setRec('h1', s.id, 1)
  const r = fakeRec(s, 'h1', Date.now() - 100 * 86400_000)
  db.prepare("DELETE FROM cameras WHERE id='h1'").run()
  cleanup(Date.now(), noPressure)
  assert.ok(r.exists() && r.indexed())
  assert.equal(db.prepare("SELECT 1 FROM camera_recording WHERE camera_id='h1'").get(), undefined)
})

test('kredensial disamarkan; H.265 diberi tag hvc1', () => {
  for (const u of ['rtsp://admin:p@ss/w@10.0.0.2:554/a', 'rtsp://10.0.0.2/user=admin_password=rahasia_channel=1', 'http://h/x?user=admin&pwd=rahasia']) {
    const r = seg.redact(`gagal membuka ${u}`)
    assert.ok(!/p@ss|w@|rahasia/.test(r), r)
  }
  assert.ok(recordArgs('rtsp://x', 'hevc', '/a').includes('hvc1'))
  assert.ok(!recordArgs('rtsp://x', 'h264', '/a').includes('hvc1'))
})

test('pemulihan: file sisa listrik padam masuk indeks, sampah kosong dibuang', { skip: !hasFfmpeg }, async () => {
  const s = newStorage('pulih')
  const dir = path.join(s.path, 'r1', '20260102')
  fs.mkdirSync(dir, { recursive: true })
  const good = path.join(dir, '20260102-030405.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '4', '-c:v', 'libx264', '-g', '10', '-movflags', '+frag_keyframe+empty_moov', good])
  fs.truncateSync(good, Math.floor(fs.statSync(good).size * 0.7))
  fs.writeFileSync(path.join(dir, '20260102-040000.mp4'), 'bukan video')
  fs.writeFileSync(path.join(dir, '20260102-050000.mp4'), '')
  assert.equal(await seg.recoverCamera(s, 'r1', 'R1'), 2)
  assert.equal(await seg.recoverCamera(s, 'r1', 'R1'), 0)
  const rows = db.prepare("SELECT status, started_at, ended_at FROM recordings WHERE camera_id='r1' ORDER BY started_at").all() as any[]
  assert.deepEqual(rows.map((r) => r.status), ['recovered', 'corrupt'])
  assert.equal(rows[0].started_at, new Date(2026, 0, 2, 3, 4, 5).getTime())
  assert.ok(rows[0].ended_at > rows[0].started_at)
  assert.equal(fs.existsSync(path.join(dir, '20260102-050000.mp4')), false)
})

test('proses perekam: merekam, instans kedua ditolak, HDD lepas berhenti, OFF berhenti', { skip: !hasFfmpeg, timeout: 120000 }, async () => {
  const s = newStorage('utama')
  newCamera('live', `http://127.0.0.1:${(web!.address() as AddressInfo).port}/i.m3u8`)
  setRec('live', s.id, 1)
  const start = () => spawn(process.execPath, ['--import', 'tsx', 'src/recorder.ts'], { env: process.env, stdio: 'ignore' })
  const rec = start()
  procs.push(rec)
  const count = () => (db.prepare("SELECT COUNT(*) n FROM recordings WHERE camera_id='live' AND status='ok'").get() as { n: number }).n
  const state = () => (db.prepare("SELECT state FROM recorder_status WHERE camera_id='live'").get() as { state: string } | undefined)?.state
  await until('dua segmen', () => count() >= 2)
  assert.equal(state(), 'recording')
  const row = db.prepare("SELECT rel_path, codec FROM recordings WHERE camera_id='live' ORDER BY started_at LIMIT 1").get() as { rel_path: string; codec: string }
  assert.equal(row.codec, 'h264')
  assert.ok((await seg.ffprobe(path.join(s.path, row.rel_path))).seconds > 0)

  if (process.platform === 'linux') {
    const second = start()
    assert.equal(await new Promise((r) => second.once('exit', r)), 1)
  }

  // Folder diganti folder kosong = persis yang terlihat saat HDD gagal ter-mount.
  fs.renameSync(s.path, s.path + '-x')
  fs.mkdirSync(s.path)
  await until('berhenti karena HDD lepas', () => state() === 'storage_error')
  await wait(1500)
  assert.deepEqual(fs.readdirSync(s.path), [])
  fs.rmdirSync(s.path)
  fs.renameSync(s.path + '-x', s.path)
  await until('merekam lagi', () => state() === 'recording')

  db.prepare("UPDATE camera_recording SET enabled=0 WHERE camera_id='live'").run()
  await until('OFF', () => state() === 'stopped')
  const exited = new Promise((r) => rec.once('exit', r))
  rec.kill('SIGTERM')
  assert.equal(await exited, 0)
})
