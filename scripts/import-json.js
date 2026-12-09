// Memindahkan data dari db.json (lowdb) ke PostgreSQL.
//   npm run import-json                 -> membaca ./db.json
//   npm run import-json -- path/ke/file.json
// PERINGATAN: data yang ada di PostgreSQL akan DIGANTI dengan isi file.
const fs = require('fs');
const path = require('path');
const db = require('../db');

(async () => {
    const file = path.resolve(process.argv[2] || path.join(__dirname, '..', 'db.json'));
    if (!fs.existsSync(file)) throw new Error('File tidak ditemukan: ' + file);
    const state = JSON.parse(fs.readFileSync(file, 'utf-8'));
    await db.migrate();
    const r = await db.importState(state);
    console.log('Import selesai dari ' + file);
    console.log('  Siswa     :', r.siswa + (r.siswaSkipped ? ' (dilewati: ' + r.siswaSkipped + ')' : ''));
    console.log('  Nilai     :', r.nilai + ' percobaan ujian (tabel nilai)' + (r.nilaiSkipped ? ' (dilewati: ' + r.nilaiSkipped + ')' : ''));
    console.log('  Jawaban   :', r.jawaban + ' baris (tabel jawaban)');
    console.log('  Paket soal:', r.bank);
    if (r.aktifSkipped) console.log('  Konfigurasi ujian aktif dilewati (paket tidak ada / kelas ganda):', r.aktifSkipped);
    console.log('Catatan: jawaban siswa lama pada ujian dengan "acak soal" tersimpan menurut urutan acak yang tidak tercatat,');
    console.log('         sehingga tampilan review lama untuk ujian tersebut tidak bisa dipetakan ulang. Nilai tetap aman.');
    await db.close();
})().catch(e => { console.error('Import gagal:', e.message + (e.detail ? '\n' + e.detail : '')); process.exit(1); });
