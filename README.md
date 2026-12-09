# CBT MJS — Computer Based Test (PostgreSQL)

Aplikasi ujian berbasis komputer (CBT) untuk sekolah. Data tersimpan di **PostgreSQL**.

## Persiapan (sekali saja)

1. **Pasang PostgreSQL** (v13+) dan Node.js (v18+).
2. **Buat database dan user** — otomatis lewat `npm run setup-db` (setelah langkah 3–4), atau manual di `psql` / pgAdmin:
   ```sql
   CREATE USER cbt_user WITH PASSWORD 'ganti_password';
   CREATE DATABASE cbt OWNER cbt_user;
   ```
3. **Atur koneksi.** Salin `.env.example` menjadi `.env`, lalu sesuaikan `DATABASE_URL`.
4. **Pasang dependensi:** `npm install`
5. **Tabel dibuat otomatis** saat server pertama kali dijalankan (atau manual: `npm run migrate`).

### Memindahkan data lama (`db.json`)

Jika sebelumnya memakai versi lowdb, pindahkan datanya satu kali:

```
npm run import-json
```

Perintah ini membaca `db.json` di folder proyek (atau `npm run import-json -- path/file.json`)
dan **mengganti** isi database dengan data tersebut. File backup `.json` dari menu admin juga bisa dipakai.
Setelah data berhasil dipindah, `db.json` tidak dipakai lagi (simpan sebagai arsip).

## Cara Menjalankan

- **Windows (tanpa terminal):** double-click `run.vbs` — server berjalan di background dan browser terbuka.
- **Windows (dengan terminal):** double-click `start.bat`, atau jalankan `node server.js`.
- Buka `http://localhost:3001` (ubah port lewat `PORT` di `.env`).
- `cek.bat` menampilkan ringkasan siswa dan paket aktif.

Saat pertama kali membuka halaman admin, password admin diisi sendiri oleh orang yang pertama login —
lakukan ini sebelum aplikasi dibuka ke jaringan sekolah.

## Struktur Project
```
CBT_MJS/
├── server.js          ← Backend (Node.js + Express): rute, penilaian, auth
├── db.js              ← Koneksi PostgreSQL + akses data + backup/restore
├── db/schema.sql      ← Skema tabel (dijalankan otomatis)
├── scripts/
│   ├── migrate.js     ← Buat/perbarui tabel
│   ├── import-json.js ← Pindahkan db.json lama ke PostgreSQL
│   └── cek.js         ← Ringkasan database (untuk cek.bat)
├── .env               ← Konfigurasi koneksi (JANGAN di-commit)
├── public/            ← Halaman siswa & admin, logo, gambar soal
├── uploads/           ← Folder upload sementara
└── docs/
```

## Tabel Database
Jawaban peserta disimpan di tabel terpisah dari `siswa`. `nomor` adalah urutan **asli** soal di paket
(0-based), bukan urutan acak yang dilihat siswa; `jawaban` bertipe `jsonb` (teks untuk PG/kompleks/esai,
objek `{"1":"A","2":"C"}` untuk menjodohkan). Soal yang tidak dijawab tidak punya baris.
**Kelola mapel:** buka menu *Bank Soal* → kartu *Kelola Mata Pelajaran* untuk menambah mapel baru (kolom di atas tabel), melihat daftar, mengganti nama
(✏️, Enter = simpan, Esc = batal), atau menghapus (🗑️). Mengganti nama otomatis berlaku untuk semua paket soal yang
memakainya. Mapel yang masih dipakai paket tidak bisa dihapus (tombolnya nonaktif); nama yang sudah ada ditolak.
Mapel yang sudah ada muncul sebagai saran otomatis pada kolom *Mata Pelajaran* di form import soal.
Endpoint (admin): `GET /get-mapel`, `POST /tambah-mapel` `{nama}`, `POST /update-mapel` `{id, nama}`, `DELETE /delete-mapel/:id`.

**Kelas** dibuat otomatis saat siswa diimport/ditambah, paket soal diimport, atau ujian diaktifkan. Nama dicocokkan tanpa
membedakan huruf besar/kecil dan spasi pinggir (`x-dkv ` = `X-DKV`), sehingga siswa tidak lagi gagal login hanya karena
beda penulisan kelas. Kelas yang masih dipakai tidak bisa dihapus (`RESTRICT`).

**Nilai untuk banyak paket:** satu siswa bisa mengikuti banyak paket soal; setiap paket punya baris sendiri di tabel `nilai`
(beserta jawaban, urutan soal, autosave, dan pelanggarannya). Ketika kelas dipindah ke paket ujian berikutnya, nilai paket
lama **tidak hilang** dan siswa bisa mengerjakan paket baru (status "Selesai" berlaku per paket, bukan per siswa).
- *Percobaan yang sedang berlaku* = percobaan pada paket yang aktif di kelas siswa (kosong bila belum dimulai); bila kelas
  tidak punya paket aktif, yang terbaru. Daftar siswa, dashboard, dan layar ujian siswa memakai percobaan ini (view `nilai_saat_ini`).
- `GET /get-nilai` — semua percobaan (siswa × paket); filter `?siswaId=` / `?paketId=`. Tabel *Hasil Ujian*, tab Koreksi Esai,
  dan cetak per kelas di admin memakainya, sehingga hasil paket lama tetap tampil (filter paket).
- Aksi admin per percobaan menerima `paketId` opsional (tanpa itu = percobaan saat ini): `/review-jawaban/:id?paketId=`,
  `/unblock-siswa`, `/reset-siswa`, `/set-diblokir`, `/update-nilai-esai`. Reset siswa hanya menghapus percobaan itu;
  *Reset semua* hanya menghapus percobaan pada paket yang sedang aktif — riwayat paket lain aman.
- Bobot PG/esai disimpan bersama nilai saat hasil dikirim, jadi koreksi esai di kemudian hari memakai bobot yang sama
  walau paketnya tidak lagi aktif.
- Menghapus paket soal tidak menghapus nilainya (hanya `soal_id` pada jawaban menjadi kosong); menghapus siswa menghapus semua percobaannya.

**Acak soal:** saklar acak soal tetap di pengaturan ujian. Urutan soal tiap siswa dibuat sekali saat login pertama dan
disimpan di tabel `acak_soal`; login ulang memakai urutan yang sama. Login serentak dari siswa yang sama aman (baris siswa
dikunci saat urutan dibuat). Reset siswa menghapus urutannya (mulai dari awal); unblock mempertahankannya beserta jawaban tersimpan sehingga siswa melanjutkan ujian; hapus paket soal ikut menghapus urutan terkait.

Mapel baru dibuat otomatis saat paket soal diimport; bila penulisannya berbeda hanya pada huruf besar/kecil atau spasi
(mis. "Koding" dan "KODING "), keduanya memakai satu baris `mapel`. Mapel yang masih dipakai paket tidak bisa dihapus.
Contoh — jumlah siswa yang menjawab "B" pada soal pertama sebuah paket:
```sql
SELECT count(*) FROM jawaban j JOIN siswa s ON s.id = j.siswa_id
WHERE s.paket_id = 1781662525253 AND j.nomor = 0 AND j.jawaban = '"B"';
```

| Tabel | Isi |
|---|---|
| `siswa` | Identitas siswa saja: NIS, nama, kelas (`kelas_id`; kosong = tanpa kelas) |
| `nilai` | **Satu baris per siswa per paket soal yang diikuti**: status ujian, nilai PG/esai/NA, bobot saat dikirim, pelanggaran, waktu mulai |
| `jawaban` | Jawaban final, **satu baris per soal** per percobaan (`siswa_id`, `paket_id`, `nomor`, `soal_id`, `jawaban`) |
| `jawaban_autosave` | Cadangan jawaban selama ujian berjalan (satu baris per percobaan) |
| `acak_soal` | Urutan soal yang diterima siswa pada tiap paket: satu baris per soal (`siswa_id`, `paket_id`, `posisi`, `soal_id`) |
| *(view)* `nilai_saat_ini` | Percobaan yang sedang berlaku untuk tiap siswa (lihat di bawah) |
| `mapel` | Daftar mata pelajaran (nama unik, huruf besar/kecil & spasi pinggir diabaikan) |
| `kelas` | Daftar kelas (nama unik, huruf besar/kecil & spasi pinggir diabaikan) |
| `bank_soal`, `soal` | Paket soal (mengacu ke `mapel` dan `kelas`) dan butir soalnya |
| `ujian_config`, `ujian_aktif_paket` | Pengaturan ujian (termasuk saklar acak soal) & paket aktif per kelas (`kelas_id`) |
| `pengaturan` | Nama sekolah, tema, dll. |
| `admin_auth`, `admin_session` | Password admin (scrypt) dan sesi login |

## Upgrade dari v2.0 – v2.5
Cukup jalankan `npm run migrate` (atau start server). Data lama dipindah otomatis: jawaban ke `jawaban`/`jawaban_autosave`,
mapel ke `mapel`, kelas ke `kelas` (variasi huruf besar/kecil & spasi disatukan; dipakai penulisan yang paling sering muncul),
urutan soal acak ke `acak_soal`, dan status/nilai/pelanggaran per siswa ke `nilai` (satu percobaan per siswa; jawaban, autosave, dan
urutan acak dikaitkan ke paketnya) — lalu kolom lamanya dihapus — dalam satu transaksi, jadi bila gagal tidak ada yang berubah.
**Buat backup dulu:** `pg_dump cbt > cbt_sebelum_upgrade.sql`. Setelah migrasi, kode v2.0 tidak bisa dipakai lagi
pada database tersebut.

## Masalah Umum

**`foreign key constraint ... cannot be implemented` / "tabel lama tidak cocok"**
Database yang dipakai sudah berisi tabel bernama sama (mis. `bank_soal`, `siswa`) dari percobaan
sebelumnya dengan tipe kolom berbeda. Server akan menyebutkan tabel dan kolom yang bentrok. Pilih:
1. Pakai database **kosong** yang baru dan ubah `DATABASE_URL` di `.env`, atau
2. Jalankan `npm run reset-db -- --yes` untuk menghapus tabel CBT lama (datanya ikut hilang), lalu
   `npm run import-json`.

## Backup
Gunakan menu Backup di admin (format JSON; memuat juga daftar mapel & kelas yang belum dipakai, serta SEMUA percobaan ujian siswa (daftar `nilai`: jawaban, urutan soal, bobot) — backup lama tanpa itu tetap bisa direstore), atau `pg_dump cbt > cbt.sql` untuk backup database penuh.

## Dependensi
express, pg, dotenv, multer, mammoth, xlsx, cookie-parser
