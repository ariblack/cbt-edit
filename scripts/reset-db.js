// Menghapus SEMUA tabel CBT (siswa, soal, pengaturan, dll.) dari database.
//   npm run reset-db -- --yes
// Berguna bila database berisi tabel lama yang bentrok. Data di tabel tersebut HILANG.
const db = require('../db');
(async () => {
    if (!process.argv.includes('--yes')) {
        console.log('Perintah ini menghapus SEMUA tabel CBT dan datanya dari database di DATABASE_URL.');
        console.log('Jalankan ulang dengan:  npm run reset-db -- --yes');
        return db.close();
    }
    await db.resetTabel();
    console.log('Tabel CBT lama dihapus. Jalankan "npm start" atau "npm run import-json" untuk membuat ulang.');
    await db.close();
})().catch(e => { console.error('Gagal:', e.message); process.exit(1); });
