// Membuat/memperbarui tabel. Server juga menjalankan ini otomatis saat start.
const db = require('../db');
db.migrate()
    .then(() => { console.log('Migrasi selesai: tabel siap dipakai.'); return db.close(); })
    .catch(e => { console.error('Migrasi gagal:', (db.pesanKoneksi(e) || e.message) + (e.detail ? '\n' + e.detail : '')); process.exit(1); });
