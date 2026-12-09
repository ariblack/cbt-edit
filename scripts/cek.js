// Ringkasan kondisi database (dipakai oleh cek.bat)
const db = require('../db');
(async () => {
    const { rows: [r] } = await db.query(`SELECT
        count(*)::int total,
        count(*) FILTER (WHERE COALESCE(v.status, 'Belum') = 'Belum')::int belum,
        count(*) FILTER (WHERE v.status = 'Selesai')::int selesai,
        count(*) FILTER (WHERE v.status = 'Diblokir')::int diblokir
        FROM siswa s LEFT JOIN nilai_saat_ini v ON v.siswa_id = s.id`);
    console.log('(Status = ujian yang sedang berlaku tiap siswa)');
    console.log('Total:', r.total, '| Belum:', r.belum, '| Selesai:', r.selesai, '| Diblokir:', r.diblokir);
    const { rows: [h] } = await db.query('SELECT count(*)::int n FROM nilai');
    console.log('Riwayat nilai (semua paket):', h.n, 'percobaan');
    const { rows: aktif } = await db.query('SELECT k.nama AS kelas FROM ujian_aktif_paket a JOIN kelas k ON k.id = a.kelas_id ORDER BY k.nama');
    console.log('\n[Paket soal aktif]');
    console.log(aktif.length ? 'Aktif untuk kelas: ' + aktif.map(a => a.kelas).join(', ') : 'TIDAK ADA paket aktif!');
    const { rows: [sz] } = await db.query('SELECT pg_size_pretty(pg_database_size(current_database())) AS size');
    console.log('\n[Ukuran database]\n' + sz.size);
    await db.close();
})().catch(e => { console.error('Gagal terhubung ke PostgreSQL:', e.message); process.exit(1); });
