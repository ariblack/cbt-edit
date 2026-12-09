// Menyiapkan database PostgreSQL lokal sesuai DATABASE_URL di .env:
//   1) membuat database (mis. "cbt_baru") bila belum ada
//   2) membuat/memperbarui tabel (sama seperti npm run migrate)
//   npm run setup-db
// Memakai user & password dari DATABASE_URL; user tersebut harus boleh membuat database
// (user "postgres" boleh).
require('dotenv').config();
const { Client } = require('pg');

(async () => {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur di .env');
    const url = new URL(process.env.DATABASE_URL);
    const namaDb = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!namaDb) throw new Error('DATABASE_URL tidak memuat nama database (…/nama_database)');

    // Sambung ke database bawaan "postgres" untuk memeriksa/membuat database tujuan
    const admin = new URL(process.env.DATABASE_URL);
    admin.pathname = '/postgres';
    const client = new Client({ connectionString: admin.toString(), ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined });
    await client.connect();
    try {
        const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [namaDb]);
        if (rowCount) {
            console.log('Database "' + namaDb + '" sudah ada.');
        } else {
            await client.query('CREATE DATABASE "' + namaDb.replace(/"/g, '""') + '"');
            console.log('Database "' + namaDb + '" berhasil dibuat.');
        }
    } finally {
        await client.end();
    }

    // db.js dimuat setelah database ada
    const db = require('../db');
    try {
        await db.migrate();
        console.log('Tabel siap dipakai. Jalankan server dengan: npm start');
    } finally {
        await db.close();
    }
})().catch(e => {
    const db = (() => { try { return require('../db'); } catch (_) { return null; } })();
    const hint = db && db.pesanKoneksi ? db.pesanKoneksi(e) : null;
    console.error('Setup database gagal: ' + (hint || e.message));
    if (e.code === '42501') console.error('User di DATABASE_URL tidak punya izin membuat database. Buat manual: CREATE DATABASE nama_db;');
    process.exit(1);
});
