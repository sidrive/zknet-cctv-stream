# NVR: backup rekaman (Tahap 1)

Merekam kamera RTSP dan HLS 24 jam langsung ke HDD, tanpa kompres ulang. Pengaturan masih lewat terminal; panel admin menyusul di Tahap 2.

## Pasang di LXC Proxmox

1. **Host Proxmox**: format HDD ke ext4, lalu mount lewat `/etc/fstab` memakai UUID dan opsi `nofail`, mis. ke `/mnt/cctv-hdd1`.
2. **Teruskan ke LXC** (ganti `101` dengan ID LXC):
   ```bash
   pct set 101 -mp0 /mnt/cctv-hdd1,mp=/mnt/nvr/hdd1
   ```
   Untuk LXC unprivileged, folder di host harus bisa ditulis user LXC. UID di host = UID di LXC + 100000, mis. `chown 101000:101000 /mnt/cctv-hdd1` untuk UID 1000.
3. **Di LXC**: pasang Node >= 20.6, `ffmpeg`, `pm2`, dan aplikasi ini (README, bagian deploy; langkahnya sama dengan STB).
4. **Isi `.env`**: `RECORD_ROOTS=/mnt/nvr`
5. Jalankan `./deploy/stb-update.sh`. Proses `zknet-cctv` dan `zknet-recorder` akan menyala.

Aplikasi web dan perekam harus di mesin yang sama karena memakai satu database SQLite.

## Nyalakan backup

```bash
npm run recorder -- storage add HDD-1 /mnt/nvr/hdd1
npm run recorder -- cameras gerbang                      # cari ID kamera
npm run recorder -- on <kamera> --storage HDD-1 --days 14
npm run recorder -- status
npm run recorder -- list <kamera>
npm run recorder -- off <kamera>
```

`<kamera>` boleh ID atau nama persis. Perubahan berlaku dalam beberapa detik, tanpa restart.

## Cara kerja

- File: `<HDD>/<id kamera>/<YYYYMMDD>/<YYYYMMDD-HHMMSS>.mp4`, satu file per 5 menit, jam lokal (Asia/Jakarta).
- **HDD dikenali dari file `.zknet-storage.json`.** Jangan dihapus. Tanpa file itu perekam berhenti, supaya rekaman tidak memenuhi disk sistem saat HDD gagal ter-mount.
- **Hapus otomatis** tiap menit: lewat masa simpan, lewat `--max-gb`, atau HDD melewati 90% (yang terlama dulu). Pakai HDD khusus: data lain di HDD yang sama ikut menghabiskan jatah rekaman.
- Kamera putus: disambung ulang otomatis, jeda 2 sampai 60 detik.
- Mematikan backup atau menghapus kamera tidak menghapus rekamannya. Rekaman kamera yang sudah dihapus hanya terhapus saat HDD penuh.
- Kamera H.265 direkam apa adanya. Opsi *Transcode* hanya berlaku untuk live view.

## Batasan saat ini

- Tanpa audio. MJPEG dan Embed belum bisa direkam.
- Yang direkam adalah URL sumber kamera itu juga; belum ada URL terpisah untuk live dan rekaman.
- NAS belum diuji.

## Uji sebelum dipakai sungguhan

1. Rekam satu kamera 24 jam, lalu `list` dan putar beberapa file dari jam berbeda.
2. `pm2 restart zknet-cctv`: rekaman tidak boleh putus.
3. Lepas mount HDD: `status` harus `storage_error`, dan folder mount tetap kosong.
4. Reboot server: perekam harus menyala sendiri (`pm2 save` dan `pm2 startup`).

Log: `pm2 logs zknet-recorder`
