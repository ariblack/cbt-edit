// db.js — koneksi PostgreSQL + akses data CBT
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');

// bigint (OID 20) dan numeric (OID 1700) secara default dikembalikan sebagai string.
// Frontend mengharapkan number (id paket = timestamp ms, ujianMulai = epoch ms).
types.setTypeParser(20, v => (v === null ? null : Number(v)));
types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
    max: Number(process.env.PGPOOL_MAX) || 10
});
pool.on('error', err => console.error('PG pool error:', err.message));

const query = (text, params) => pool.query(text, params);

async function tx(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw e;
    } finally {
        client.release();
    }
}

// Struktur kolom yang diharapkan. Dipakai untuk mendeteksi tabel lama yang bentrok
// (mis. sisa percobaan sebelumnya) SEBELUM skema dijalankan.
const TABEL_APP = ['acak_soal', 'jawaban', 'nilai', 'jawaban_autosave', 'soal', 'ujian_aktif_paket', 'siswa', 'bank_soal', 'mapel', 'kelas', 'ujian_config', 'pengaturan', 'admin_auth', 'admin_session'];
const EXPECTED = {
    admin_auth: { id: 'smallint', password: 'text', is_set: 'boolean' },
    admin_session: { token_hash: 'text', expires_at: 'timestamp with time zone' },
    ujian_config: { id: 'smallint', durasi: 'integer', tampilkan_nilai: 'boolean', max_pelanggaran: 'integer', pesan_pelanggaran: 'text', deteksi_pelanggaran: 'boolean', alarm_type: 'text', alarm_durasi: 'integer', acak_soal: 'boolean', durasi_per_paket: 'boolean' },
    pengaturan: { id: 'smallint', nama_sekolah: 'text', nama_aplikasi: 'text', ukuran_sekolah: 'integer', ukuran_aplikasi: 'integer', tema: 'text', tema_login: 'text', layout_login: 'text' },
    mapel: { id: 'integer', nama: 'text', created_at: 'timestamp with time zone' },
    kelas: { id: 'integer', nama: 'text', created_at: 'timestamp with time zone' },
    nilai: { siswa_id: 'text', paket_id: 'bigint', status: 'text', nilai_otomatis: 'double precision', nilai_esai: 'double precision', total_nilai: 'double precision', na: 'double precision', bobot_pg: 'integer', bobot_esai: 'integer', pelanggaran: 'integer', log_pelanggaran: 'jsonb', selesai_otomatis: 'boolean', ujian_mulai: 'bigint', selesai_pada: 'timestamp with time zone', created_at: 'timestamp with time zone' },
    acak_soal: { siswa_id: 'text', paket_id: 'bigint', posisi: 'integer', soal_id: 'bigint' },
    bank_soal: { id: 'bigint', mapel_id: 'integer', kelas_id: 'integer', created_at: 'timestamp with time zone' },
    soal: { id: 'bigint', bank_id: 'bigint', urut: 'integer', konten: 'text', pilihan: 'jsonb', kunci: 'text', tipe: 'text' },
    ujian_aktif_paket: { id: 'integer', paket_id: 'bigint', kelas_id: 'integer', bobot_pg: 'integer', bobot_esai: 'integer', durasi: 'integer' },
    jawaban: { siswa_id: 'text', paket_id: 'bigint', nomor: 'integer', soal_id: 'bigint', jawaban: 'jsonb', updated_at: 'timestamp with time zone' },
    jawaban_autosave: { siswa_id: 'text', paket_id: 'bigint', data: 'jsonb', updated_at: 'timestamp with time zone' },
    siswa: { id: 'text', username: 'text', nama: 'text', kelas_id: 'integer', created_at: 'timestamp with time zone' }
};

async function cekSkemaLama() {
    const { rows } = await pool.query(
        `SELECT table_name, column_name, data_type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = ANY($1)`, [TABEL_APP]);
    const ada = {};
    rows.forEach(r => { (ada[r.table_name] = ada[r.table_name] || {})[r.column_name] = r.data_type; });
    const masalah = [];
    // Versi lama menyimpan mapel/kelas sebagai kolom teks; itu masih bisa dimigrasi otomatis.
    // Versi lama: jawaban/autosave/acak_soal belum per paket (kolom paket_id); dimigrasi otomatis.
    const BARU = { jawaban: ['paket_id'], jawaban_autosave: ['paket_id'], acak_soal: ['paket_id'] };
    const LAMA = { bank_soal: { mapel_id: 'mapel', kelas_id: 'kelas' }, siswa: { kelas_id: 'kelas' }, ujian_aktif_paket: { kelas_id: 'kelas' } };
    Object.keys(ada).forEach(t => {
        Object.entries(EXPECTED[t]).forEach(([col, tipe]) => {
            if (!(col in ada[t])) {
                const lama = LAMA[t] && LAMA[t][col];
                if (lama && ada[t][lama] === 'text') return;
                if (BARU[t] && BARU[t].includes(col)) return;
                masalah.push('tabel "' + t + '": kolom "' + col + '" tidak ada');
            } else if (ada[t][col] !== tipe) masalah.push('tabel "' + t + '": kolom "' + col + '" bertipe ' + ada[t][col] + ' (seharusnya ' + tipe + ')');
        });
    });
    if (masalah.length) {
        throw new Error(
            'Database sudah berisi tabel lama yang tidak cocok dengan skema CBT:\n  - ' + masalah.join('\n  - ') +
            '\n\nSolusi (pilih salah satu):\n' +
            '  1) Pakai database KOSONG yang baru, lalu ubah DATABASE_URL di .env, ATAU\n' +
            '  2) Hapus tabel lama ini dengan: npm run reset-db -- --yes   (SEMUA data di tabel tersebut hilang)');
    }
}

async function resetTabel() {
    await pool.query('DROP TABLE IF EXISTS ' + TABEL_APP.join(', ') + ' CASCADE');
}

// Versi lama: bank_soal.mapel (teks). Pindahkan ke tabel mapel + bank_soal.mapel_id (satu transaksi).
async function migrasiMapel() {
    const { rows } = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'bank_soal' AND column_name = 'mapel'`);
    if (!rows.length) return null;
    return tx(async c => {
        await c.query('ALTER TABLE bank_soal ADD COLUMN IF NOT EXISTS mapel_id integer REFERENCES mapel(id) ON DELETE RESTRICT');
        const m = await c.query(
            // Bila satu mapel ditulis berbeda-beda (mis. "KODING" / "koding "), pakai penulisan yang
            // paling sering muncul; jika seri, yang paling lama.
            `INSERT INTO mapel (nama)
             SELECT DISTINCT ON (lower(n)) n FROM (
                 SELECT COALESCE(NULLIF(btrim(mapel), ''), '-') AS n, count(*) AS c, min(id) AS mi
                 FROM bank_soal GROUP BY 1
             ) x ORDER BY lower(n), c DESC, mi
             ON CONFLICT DO NOTHING`);
        await c.query(
            `UPDATE bank_soal b SET mapel_id = m.id FROM mapel m
             WHERE lower(btrim(m.nama)) = lower(COALESCE(NULLIF(btrim(b.mapel), ''), '-'))`);
        await c.query('ALTER TABLE bank_soal ALTER COLUMN mapel_id SET NOT NULL');
        await c.query('ALTER TABLE bank_soal DROP COLUMN mapel');
        const b = await c.query('SELECT count(*)::int n FROM bank_soal');
        return { mapel: m.rowCount, paket: b.rows[0].n };
    });
}

// Versi lama: kolom teks kelas di siswa / bank_soal / ujian_aktif_paket → tabel kelas + kelas_id (satu transaksi).
async function migrasiKelas() {
    const { rows } = await pool.query(
        `SELECT table_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND column_name = 'kelas'
           AND table_name IN ('siswa', 'bank_soal', 'ujian_aktif_paket')`);
    const lama = new Set(rows.map(r => r.table_name));
    if (!lama.size) return null;
    return tx(async c => {
        for (const t of lama) {
            await c.query('ALTER TABLE ' + t + ' ADD COLUMN IF NOT EXISTS kelas_id integer REFERENCES kelas(id) ON DELETE RESTRICT');
        }
        // Satu nama kelas bisa tertulis berbeda-beda (mis. "X-DKV" / "x-dkv "): pakai penulisan yang
        // paling sering muncul di seluruh tabel; jika seri, urut abjad. Kelas kosong: siswa → NULL (tanpa kelas),
        // paket/ujian aktif → "-".
        const sumber = [];
        if (lama.has('siswa')) sumber.push("SELECT btrim(kelas) AS n FROM siswa WHERE btrim(kelas) <> ''");
        if (lama.has('bank_soal')) sumber.push("SELECT COALESCE(NULLIF(btrim(kelas), ''), '-') AS n FROM bank_soal");
        if (lama.has('ujian_aktif_paket')) sumber.push("SELECT COALESCE(NULLIF(btrim(kelas), ''), '-') AS n FROM ujian_aktif_paket");
        const k = await c.query(
            `INSERT INTO kelas (nama)
             SELECT DISTINCT ON (lower(n)) n FROM (
                 SELECT n, count(*) AS c FROM (${sumber.join(' UNION ALL ')}) u GROUP BY n
             ) x ORDER BY lower(n), c DESC, n
             ON CONFLICT DO NOTHING`);
        const hasil = { kelas: k.rowCount, siswa: 0, aktifDuplikat: 0 };
        if (lama.has('siswa')) {
            const r = await c.query(
                `UPDATE siswa s SET kelas_id = k.id FROM kelas k
                 WHERE btrim(s.kelas) <> '' AND lower(btrim(k.nama)) = lower(btrim(s.kelas))`);
            hasil.siswa = r.rowCount;
            await c.query('ALTER TABLE siswa DROP COLUMN kelas');
        }
        if (lama.has('bank_soal')) {
            await c.query(
                `UPDATE bank_soal b SET kelas_id = k.id FROM kelas k
                 WHERE lower(btrim(k.nama)) = lower(COALESCE(NULLIF(btrim(b.kelas), ''), '-'))`);
            await c.query('ALTER TABLE bank_soal ALTER COLUMN kelas_id SET NOT NULL');
            await c.query('ALTER TABLE bank_soal DROP COLUMN kelas');
        }
        if (lama.has('ujian_aktif_paket')) {
            await c.query(
                `UPDATE ujian_aktif_paket a SET kelas_id = k.id FROM kelas k
                 WHERE lower(btrim(k.nama)) = lower(COALESCE(NULLIF(btrim(a.kelas), ''), '-'))`);
            // Penyatuan huruf besar/kecil bisa membuat dua baris untuk kelas yang sama: simpan yang paling lama
            const d = await c.query('DELETE FROM ujian_aktif_paket a USING ujian_aktif_paket b WHERE a.kelas_id = b.kelas_id AND a.id > b.id');
            hasil.aktifDuplikat = d.rowCount;
            await c.query('ALTER TABLE ujian_aktif_paket ALTER COLUMN kelas_id SET NOT NULL');
            await c.query('ALTER TABLE ujian_aktif_paket ADD UNIQUE (kelas_id)');
            await c.query('ALTER TABLE ujian_aktif_paket DROP COLUMN kelas');
        }
        return hasil;
    });
}

// MIGRASI NILAI — satu proses untuk semua versi lama (v2.0 – v2.5).
// Di versi lama, status/nilai/pelanggaran/waktu mulai ada di tabel siswa (satu paket per siswa), sedangkan
// jawaban, cadangan autosave, dan urutan acak tersimpan sebagai kolom JSON di siswa (v2.0 – v2.4) atau tabel
// terpisah berkunci siswa saja (v2.1 – v2.5). Hasil: tabel nilai (satu baris per siswa per paket) dan
// jawaban / jawaban_autosave / acak_soal yang dikaitkan ke paket tersebut. Satu transaksi: gagal = tidak berubah.
async function migrasiNilai() {
    const ada = async (tabel, kolom) => (await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
        [tabel, kolom])).rowCount > 0;
    if (!(await ada('siswa', 'status'))) return null;

    const json = { jawaban: await ada('siswa', 'jawaban_siswa'), auto: await ada('siswa', 'jawaban_autosave'), acak: await ada('siswa', 'urutan_soal') };
    const lama = { jawaban: !(await ada('jawaban', 'paket_id')), auto: !(await ada('jawaban_autosave', 'paket_id')), acak: !(await ada('acak_soal', 'paket_id')) };

    // Paket yang diikuti siswa: paket hasil → paket di urutan acak → paket aktif kelasnya
    const paketAcak = [];
    if (json.acak) paketAcak.push(`CASE WHEN (s.urutan_soal ->> 'paketId') ~ '^[0-9]+$' THEN (s.urutan_soal ->> 'paketId')::bigint END`);
    if (lama.acak) paketAcak.push('(SELECT so.bank_id FROM acak_soal a JOIN soal so ON so.id = a.soal_id WHERE a.siswa_id = s.id LIMIT 1)');
    // siswa yang punya jejak ujian (selain "belum mulai sama sekali")
    const jejak = [`s.status <> 'Belum'`, 's.ujian_mulai IS NOT NULL', 's.pelanggaran > 0', 's.paket_id IS NOT NULL'];
    if (json.acak) jejak.push('s.urutan_soal IS NOT NULL');
    if (json.auto) jejak.push('s.jawaban_autosave IS NOT NULL');
    if (lama.acak) jejak.push('EXISTS (SELECT 1 FROM acak_soal a WHERE a.siswa_id = s.id)');
    if (lama.auto) jejak.push('EXISTS (SELECT 1 FROM jawaban_autosave x WHERE x.siswa_id = s.id)');
    const adaData = '(' + jejak.join(' OR ') + ')';

    return tx(async c => {
        // 1) satu percobaan per siswa
        const ins = await c.query(
            `INSERT INTO nilai (siswa_id, paket_id, status, nilai_otomatis, nilai_esai, total_nilai, na, bobot_pg, bobot_esai,
                                pelanggaran, log_pelanggaran, selesai_otomatis, ujian_mulai, created_at)
             SELECT s.id, p.paket_id, s.status, s.nilai_otomatis, s.nilai_esai, s.total_nilai, s.na,
                    CASE WHEN ap.paket_id = p.paket_id THEN ap.bobot_pg END,
                    CASE WHEN ap.paket_id = p.paket_id THEN ap.bobot_esai END,
                    s.pelanggaran, s.log_pelanggaran, s.selesai_otomatis, s.ujian_mulai, s.created_at
             FROM siswa s
             LEFT JOIN ujian_aktif_paket ap ON ap.kelas_id = s.kelas_id
             CROSS JOIN LATERAL (SELECT COALESCE(s.paket_id, ${paketAcak.concat(['ap.paket_id']).join(', ')}) AS paket_id) p
             WHERE p.paket_id IS NOT NULL AND ${adaData}
             ON CONFLICT DO NOTHING`);
        const lewat = await c.query(`SELECT count(*)::int AS n FROM siswa s WHERE ${adaData} AND NOT EXISTS (SELECT 1 FROM nilai n WHERE n.siswa_id = s.id)`);
        const hasil = { nilai: ins.rowCount, tanpaPaket: lewat.rows[0].n, jawaban: 0, autosave: 0, acak: 0, yatim: 0 };

        // 2a) jawaban final
        if (json.jawaban) {
            const r = await c.query(
                `INSERT INTO jawaban (siswa_id, paket_id, nomor, soal_id, jawaban)
                 SELECT n.siswa_id, n.paket_id, e.nomor, so.id, e.value
                 FROM nilai n JOIN siswa s ON s.id = n.siswa_id AND s.paket_id = n.paket_id
                 CROSS JOIN LATERAL (
                     SELECT key::int AS nomor, value
                     FROM jsonb_each(CASE WHEN jsonb_typeof(s.jawaban_siswa) = 'object' THEN s.jawaban_siswa ELSE '{}'::jsonb END)
                     WHERE key ~ '^[0-9]{1,6}$' AND value NOT IN ('""'::jsonb, 'null'::jsonb)
                 ) e
                 LEFT JOIN soal so ON so.bank_id = n.paket_id AND so.urut = e.nomor
                 ON CONFLICT DO NOTHING`);
            hasil.jawaban = r.rowCount;
        }
        // 2b) cadangan autosave
        if (json.auto) {
            const r = await c.query(
                `INSERT INTO jawaban_autosave (siswa_id, paket_id, data)
                 SELECT n.siswa_id, n.paket_id, s.jawaban_autosave FROM nilai n JOIN siswa s ON s.id = n.siswa_id
                 WHERE jsonb_typeof(s.jawaban_autosave) = 'object'
                 ON CONFLICT DO NOTHING`);
            hasil.autosave = r.rowCount;
        }
        // 2c) urutan acak
        if (json.acak) {
            const r = await c.query(
                `INSERT INTO acak_soal (siswa_id, paket_id, posisi, soal_id)
                 SELECT s.id, n.paket_id, (e.ord - 1)::int, so.id
                 FROM siswa s JOIN nilai n ON n.siswa_id = s.id
                 CROSS JOIN LATERAL jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(s.urutan_soal -> 'ids') = 'array' THEN s.urutan_soal -> 'ids' ELSE '[]'::jsonb END
                 ) WITH ORDINALITY AS e(val, ord)
                 JOIN soal so ON so.id = CASE WHEN e.val ~ '^[0-9]+$' THEN e.val::bigint END AND so.bank_id = n.paket_id
                 ON CONFLICT DO NOTHING`);
            hasil.acak = r.rowCount;
        }
        // 2d) tabel bentuk lama (berkunci siswa saja, tanpa paket_id): tambahkan paket_id dan ganti kuncinya
        const kunci = {
            jawaban: ['PRIMARY KEY (siswa_id, paket_id, nomor)'],
            jawaban_autosave: ['PRIMARY KEY (siswa_id, paket_id)'],
            acak_soal: ['PRIMARY KEY (siswa_id, paket_id, posisi)', 'UNIQUE (siswa_id, paket_id, soal_id)']
        };
        const kunciLama = { jawaban: lama.jawaban, jawaban_autosave: lama.auto, acak_soal: lama.acak };
        for (const t of Object.keys(kunci)) {
            if (!kunciLama[t]) continue;
            await c.query('ALTER TABLE ' + t + ' ADD COLUMN paket_id bigint');
            await c.query('UPDATE ' + t + ' x SET paket_id = n.paket_id FROM nilai n WHERE n.siswa_id = x.siswa_id');
            if (t === 'acak_soal') {   // urutan milik paket lain (basi) dibuang
                await c.query('DELETE FROM acak_soal a USING soal so WHERE so.id = a.soal_id AND a.paket_id IS NOT NULL AND so.bank_id <> a.paket_id');
            }
            const d = await c.query('DELETE FROM ' + t + ' WHERE paket_id IS NULL');   // yatim: siswanya tak punya percobaan
            hasil.yatim += d.rowCount;
            await c.query('ALTER TABLE ' + t + ' ALTER COLUMN paket_id SET NOT NULL');
            const { rows: kl } = await c.query(
                `SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass
                   AND (contype IN ('p', 'u') OR (contype = 'f' AND confrelid = 'siswa'::regclass))`, [t]);
            for (const k of kl) await c.query('ALTER TABLE ' + t + ' DROP CONSTRAINT "' + k.conname + '"');
            for (const k of kunci[t]) await c.query('ALTER TABLE ' + t + ' ADD ' + k);
            await c.query('ALTER TABLE ' + t + ' ADD FOREIGN KEY (siswa_id, paket_id) REFERENCES nilai(siswa_id, paket_id) ON DELETE CASCADE');
        }
        // 3) buang kolom lama dari siswa
        const buang = ['status', 'nilai_otomatis', 'nilai_esai', 'total_nilai', 'na', 'paket_id', 'pelanggaran', 'log_pelanggaran', 'selesai_otomatis', 'ujian_mulai'];
        if (json.jawaban) buang.push('jawaban_siswa');
        if (json.auto) buang.push('jawaban_autosave');
        if (json.acak) buang.push('urutan_soal');
        await c.query('ALTER TABLE siswa ' + buang.map(k => 'DROP COLUMN ' + k).join(', '));
        return hasil;
    });
}

// View "nilai_saat_ini": SATU baris per siswa = percobaan yang sedang berlaku.
//  • kelas punya paket aktif → percobaan pada paket aktif itu (kosong bila belum mulai)
//  • kelas tanpa paket aktif → percobaan terbaru
// Dipakai daftar siswa, dashboard, serta semua endpoint siswa yang hanya mengenal userId.
const VIEW_NILAI_SAAT_INI = `
    DROP VIEW IF EXISTS nilai_saat_ini;
    CREATE VIEW nilai_saat_ini AS
    SELECT s.id AS siswa_id, n.paket_id, n.status, n.nilai_otomatis, n.nilai_esai, n.total_nilai, n.na,
           n.bobot_pg, n.bobot_esai, n.pelanggaran, n.log_pelanggaran, n.selesai_otomatis, n.ujian_mulai, n.selesai_pada
    FROM siswa s
    LEFT JOIN ujian_aktif_paket ap ON ap.kelas_id = s.kelas_id
    LEFT JOIN LATERAL (
        SELECT x.* FROM nilai x
        WHERE x.siswa_id = s.id AND (ap.paket_id IS NULL OR x.paket_id = ap.paket_id)
        ORDER BY COALESCE(x.ujian_mulai, 0) DESC, x.created_at DESC, x.paket_id DESC
        LIMIT 1
    ) n ON true`;

async function migrate() {
    await cekSkemaLama();
    const sql = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf-8');
    await pool.query(sql);
    const mm = await migrasiMapel();
    if (mm) console.log('Migrasi mapel: ' + mm.mapel + ' mapel dibuat dari ' + mm.paket + ' paket soal.');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_bank_soal_mapel ON bank_soal (mapel_id)');
    const mk = await migrasiKelas();
    if (mk) console.log('Migrasi kelas: ' + mk.kelas + ' kelas dibuat, ' + mk.siswa + ' siswa dihubungkan' + (mk.aktifDuplikat ? ' (' + mk.aktifDuplikat + ' konfigurasi ujian ganda dibuang)' : '') + '.');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_siswa_kelas_id ON siswa (kelas_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_bank_soal_kelas ON bank_soal (kelas_id)');
    const mn = await migrasiNilai();
    if (mn) {
        const { rows: [t] } = await pool.query(`SELECT (SELECT count(*) FROM jawaban)::int AS j, (SELECT count(*) FROM jawaban_autosave)::int AS a, (SELECT count(*) FROM acak_soal)::int AS o`);
        console.log('Migrasi nilai: ' + mn.nilai + ' percobaan ujian dipindah ke tabel "nilai"' + (mn.tanpaPaket ? ' (' + mn.tanpaPaket + ' siswa dilewati: paket tidak diketahui)' : '') +
            '. Tabel per paket kini berisi: ' + t.j + ' jawaban, ' + t.a + ' autosave, ' + t.o + ' baris urutan acak.');
    }
    await pool.query(VIEW_NILAI_SAAT_INI);
    await pool.query('INSERT INTO admin_auth (id) VALUES (1) ON CONFLICT DO NOTHING');
    await pool.query('INSERT INTO ujian_config (id) VALUES (1) ON CONFLICT DO NOTHING');
    await pool.query('INSERT INTO pengaturan (id) VALUES (1) ON CONFLICT DO NOTHING');
}

// ─── MAPPER: baris DB → bentuk JSON lama (agar frontend tidak perlu diubah) ───
function mapSiswa(r) {
    if (!r) return null;
    const s = {
        id: r.id, username: r.username, nama: r.nama, kelas: r.kelas, status: r.status,
        nilaiOtomatis: r.nilai_otomatis, nilaiEsai: r.nilai_esai, totalNilai: r.total_nilai, na: r.na,
        jawabanSiswa: r.jawaban_siswa || {}, paketId: r.paket_id,
        pelanggaran: r.pelanggaran, logPelanggaran: r.log_pelanggaran || [],
        selesaiOtomatis: r.selesai_otomatis, ujianMulai: r.ujian_mulai
    };
    if (r.bobot_pg !== null && r.bobot_pg !== undefined) { s.bobotPG = r.bobot_pg; s.bobotEsai = r.bobot_esai; }
    if (r.jawaban_autosave) s.jawabanAutoSave = r.jawaban_autosave;
    return s;
}

// SELECT siswa beserta jawabannya digabung kembali menjadi objek {nomor: jawaban}
// (bentuk JSON yang sama seperti sebelumnya, sehingga frontend tidak berubah).
// SELECT siswa + data nilai dari `sumber` (alias v) + jawaban percobaan itu, dalam bentuk JSON lama
// (siswa dengan status/nilai/jawabanSiswa), sehingga frontend tidak berubah.
function siswaSelect(sumber) {
    return `
    SELECT s.*, COALESCE(k.nama, '') AS kelas,
           COALESCE(v.status, 'Belum') AS status, COALESCE(v.nilai_otomatis, 0) AS nilai_otomatis,
           COALESCE(v.nilai_esai, 0) AS nilai_esai, COALESCE(v.total_nilai, 0) AS total_nilai, COALESCE(v.na, 0) AS na,
           v.bobot_pg, v.bobot_esai, v.paket_id AS paket_id, COALESCE(v.pelanggaran, 0) AS pelanggaran,
           COALESCE(v.log_pelanggaran, '[]'::jsonb) AS log_pelanggaran, COALESCE(v.selesai_otomatis, false) AS selesai_otomatis,
           v.ujian_mulai AS ujian_mulai,
           COALESCE((SELECT jsonb_object_agg(j.nomor::text, j.jawaban) FROM jawaban j
                     WHERE j.siswa_id = s.id AND j.paket_id = v.paket_id), '{}'::jsonb) AS jawaban_siswa
    FROM siswa s LEFT JOIN kelas k ON k.id = s.kelas_id LEFT JOIN ${sumber}`;
}
const SISWA_SELECT = siswaSelect('nilai_saat_ini v ON v.siswa_id = s.id');                              // percobaan saat ini
const SISWA_SELECT_PAKET = siswaSelect('nilai v ON v.siswa_id = s.id AND v.paket_id = $2');            // percobaan pada paket tertentu

// Baris siswa mentah (+ nama kelas) berdasarkan username/NIS — untuk proses login.
async function getSiswaByUsername(username, c = pool) {
    const { rows } = await c.query(
        `SELECT s.*, COALESCE(k.nama, '') AS kelas FROM siswa s LEFT JOIN kelas k ON k.id = s.kelas_id WHERE s.username = $1`, [username]);
    return rows[0] || null;
}

// Daftar siswa: satu baris per siswa, berisi percobaan yang sedang berlaku (lihat view nilai_saat_ini).
async function getSiswaList(c = pool) {
    const { rows } = await c.query(SISWA_SELECT + ' ORDER BY s.created_at, s.id');
    return rows.map(mapSiswa);
}

// Satu siswa; bila paketId diberikan → data percobaan pada paket itu (kosong bila belum pernah mengikutinya).
async function getSiswaById(id, c = pool, paketId = null) {
    if (paketId !== null && paketId !== undefined && Number.isFinite(Number(paketId))) {
        const { rows } = await c.query(SISWA_SELECT_PAKET + ' WHERE s.id = $1', [String(id), Number(paketId)]);
        return rows[0] ? mapSiswa(rows[0]) : null;
    }
    const { rows } = await c.query(SISWA_SELECT + ' WHERE s.id = $1', [String(id)]);
    return rows[0] ? mapSiswa(rows[0]) : null;
}

// Semua percobaan (siswa × paket) dalam bentuk baris-siswa; filter opsional siswaId / paketId.
async function getNilaiList(c = pool, { siswaId = null, paketId = null } = {}) {
    const { rows } = await c.query(
        `SELECT s.id, s.username, s.nama, COALESCE(k.nama, '') AS kelas, n.paket_id, n.status, n.nilai_otomatis, n.nilai_esai,
                n.total_nilai, n.na, n.bobot_pg, n.bobot_esai, n.pelanggaran, n.log_pelanggaran, n.selesai_otomatis, n.ujian_mulai,
                COALESCE((SELECT jsonb_object_agg(j.nomor::text, j.jawaban) FROM jawaban j
                          WHERE j.siswa_id = n.siswa_id AND j.paket_id = n.paket_id), '{}'::jsonb) AS jawaban_siswa
         FROM nilai n JOIN siswa s ON s.id = n.siswa_id LEFT JOIN kelas k ON k.id = s.kelas_id
         WHERE ($1::text IS NULL OR n.siswa_id = $1) AND ($2::bigint IS NULL OR n.paket_id = $2)
         ORDER BY s.created_at, s.id, COALESCE(n.ujian_mulai, 0), n.paket_id`,
        [siswaId === null || siswaId === undefined ? null : String(siswaId),
            paketId === null || paketId === undefined || !Number.isFinite(Number(paketId)) ? null : Number(paketId)]);
    return rows.map(mapSiswa);
}

// ─── PERCOBAAN (baris tabel nilai) ───
async function getNilaiRow(c, siswaId, paketId, kunci = false) {
    const { rows } = await c.query('SELECT * FROM nilai WHERE siswa_id = $1 AND paket_id = $2' + (kunci ? ' FOR UPDATE' : ''), [siswaId, paketId]);
    return rows[0] || null;
}

// Percobaan yang sedang berlaku untuk siswa (null bila belum ada). Siswa tidak dikenal → undefined.
async function getNilaiSaatIni(c, siswaId, kunci = false) {
    const { rows: [v] } = await c.query('SELECT paket_id FROM nilai_saat_ini WHERE siswa_id = $1', [siswaId]);
    if (!v) return undefined;
    if (v.paket_id === null) return null;
    return getNilaiRow(c, siswaId, v.paket_id, kunci);
}

// Percobaan pada paket yang diminta bila ada, jika tidak → percobaan saat ini.
async function resolveNilai(c, siswaId, paketId, kunci = false) {
    if (paketId !== null && paketId !== undefined && Number.isFinite(Number(paketId))) {
        const n = await getNilaiRow(c, siswaId, Number(paketId), kunci);
        if (n) return n;
    }
    return getNilaiSaatIni(c, siswaId, kunci);
}

async function pastikanNilai(c, siswaId, paketId) {
    await c.query('INSERT INTO nilai (siswa_id, paket_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [siswaId, paketId]);
}

// Menyimpan jawaban final (kunci = nomor ASLI soal) sebagai satu baris per soal; menggantikan yang lama.
// Baris nilai (siswa, paket) harus sudah ada.
async function simpanJawaban(c, siswaId, paketId, jawaban) {
    await c.query('DELETE FROM jawaban WHERE siswa_id = $1 AND paket_id = $2', [siswaId, paketId]);
    const nomor = [], nilai = [];
    Object.keys(jawaban || {}).forEach(k => {
        if (!/^\d{1,6}$/.test(k)) return;
        const v = jawaban[k];
        if (v === null || v === undefined || v === '') return;
        nomor.push(Number(k)); nilai.push(JSON.stringify(v));
    });
    if (!nomor.length) return 0;
    await c.query(
        `INSERT INTO jawaban (siswa_id, paket_id, nomor, soal_id, jawaban)
         SELECT $1, $2::bigint, u.nomor, (SELECT so.id FROM soal so WHERE so.bank_id = $2::bigint AND so.urut = u.nomor), u.jawaban::jsonb
         FROM unnest($3::int[], $4::text[]) AS u(nomor, jawaban)`,
        [siswaId, paketId, nomor, nilai]);
    return nomor.length;
}

async function getUjian(c = pool) {
    const [{ rows: [u] }, { rows: aktif }] = await Promise.all([
        c.query('SELECT * FROM ujian_config WHERE id = 1'),
        c.query('SELECT a.*, k.nama AS kelas FROM ujian_aktif_paket a JOIN kelas k ON k.id = a.kelas_id ORDER BY a.id')
    ]);
    return {
        aktifPaket: aktif.map(a => {
            const item = { paketId: a.paket_id, kelas: a.kelas, kelasId: a.kelas_id, bobotPG: a.bobot_pg, bobotEsai: a.bobot_esai };
            if (a.durasi) item.durasi = a.durasi;
            return item;
        }),
        durasi: u.durasi, tampilkanNilai: u.tampilkan_nilai, maxPelanggaran: u.max_pelanggaran,
        pesanPelanggaran: u.pesan_pelanggaran, deteksiPelanggaran: u.deteksi_pelanggaran,
        alarmType: u.alarm_type, alarmDurasi: u.alarm_durasi, acakSoal: u.acak_soal,
        durasiPerPaket: u.durasi_per_paket, durasiPerSoal: u.durasi_per_soal || 0
    };
}

async function getPengaturan(c = pool) {
    const { rows: [p] } = await c.query('SELECT * FROM pengaturan WHERE id = 1');
    return {
        namaSekolah: p.nama_sekolah, namaAplikasi: p.nama_aplikasi,
        ukuranSekolah: p.ukuran_sekolah, ukuranAplikasi: p.ukuran_aplikasi,
        tema: p.tema, temaLogin: p.tema_login, layoutLogin: p.layout_login
    };
}

const BANK_SELECT = `
    SELECT b.id, m.nama AS mapel, b.mapel_id AS "mapelId", k.nama AS kelas, b.kelas_id AS "kelasId",
           COALESCE(json_agg(json_build_object(
               'id', s.id, 'konten', s.konten, 'pilihan', s.pilihan, 'kunci', s.kunci, 'tipe', s.tipe
           ) ORDER BY s.urut) FILTER (WHERE s.id IS NOT NULL), '[]'::json) AS "daftarSoal"
    FROM bank_soal b JOIN mapel m ON m.id = b.mapel_id JOIN kelas k ON k.id = b.kelas_id LEFT JOIN soal s ON s.bank_id = b.id`;

async function getAllBanks(c = pool) {
    const { rows } = await c.query(BANK_SELECT + ' GROUP BY b.id, m.id, k.id ORDER BY b.id');
    return rows;
}

async function getBank(id, c = pool) {
    if (id === null || id === undefined || !Number.isFinite(Number(id))) return null;
    const { rows } = await c.query(BANK_SELECT + ' WHERE b.id = $1 GROUP BY b.id, m.id, k.id', [Number(id)]);
    return rows[0] || null;
}

async function nextBankId(c) {
    const { rows } = await c.query('SELECT GREATEST($1::bigint, COALESCE(MAX(id), 0) + 1) AS id FROM bank_soal', [Date.now()]);
    return rows[0].id;
}

async function insertSoalList(c, bankId, daftarSoal) {
    if (!daftarSoal.length) return;
    await c.query(
        `INSERT INTO soal (bank_id, urut, konten, pilihan, kunci, tipe)
         SELECT $1, u.urut, u.konten, u.pilihan::jsonb, u.kunci, u.tipe
         FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(urut, konten, pilihan, kunci, tipe)`,
        [
            bankId,
            daftarSoal.map((_, i) => i),
            daftarSoal.map(s => String(s.konten || '')),
            daftarSoal.map(s => JSON.stringify(Array.isArray(s.pilihan) ? s.pilihan : [])),
            daftarSoal.map(s => String(s.kunci || '')),
            daftarSoal.map(s => String(s.tipe || ''))
        ]
    );
}

// Mengembalikan id mapel; membuatnya bila belum ada (nama dibandingkan tanpa beda huruf besar/kecil & spasi pinggir).
async function getOrCreateMapel(c, nama) {
    const n = String(nama === undefined || nama === null ? '' : nama).replace(/[<>]/g, '').trim() || '-';
    const { rows: [r] } = await c.query(
        `INSERT INTO mapel (nama) VALUES ($1)
         ON CONFLICT ((lower(btrim(nama)))) DO UPDATE SET nama = mapel.nama RETURNING id`, [n]);
    return r.id;
}

// Mengembalikan id kelas (membuatnya bila belum ada). Nama kosong → null, kecuali { wajib: true } → kelas "-".
async function getOrCreateKelas(c, nama, { wajib = false } = {}) {
    let n = String(nama === undefined || nama === null ? '' : nama).replace(/[<>]/g, '').trim();
    if (!n) { if (!wajib) return null; n = '-'; }
    const { rows: [r] } = await c.query(
        `INSERT INTO kelas (nama) VALUES ($1)
         ON CONFLICT ((lower(btrim(nama)))) DO UPDATE SET nama = kelas.nama RETURNING id`, [n]);
    return r.id;
}

async function createBank(c, { mapel, kelas, daftarSoal }) {
    const id = await nextBankId(c);
    const mapelId = await getOrCreateMapel(c, mapel);
    const kelasId = await getOrCreateKelas(c, kelas, { wajib: true });
    await c.query('INSERT INTO bank_soal (id, mapel_id, kelas_id) VALUES ($1, $2, $3)', [id, mapelId, kelasId]);
    await insertSoalList(c, id, daftarSoal);
    return id;
}

// ─── ACAK SOAL ───────────────────────────────────────────────────────────────
function acakArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// Menyimpan urutan soal siswa: ids[posisi] = soal_id (menggantikan urutan lama).
async function simpanAcak(c, siswaId, paketId, ids) {
    await c.query('DELETE FROM acak_soal WHERE siswa_id = $1 AND paket_id = $2', [siswaId, paketId]);
    if (!ids.length) return;
    await c.query(
        `INSERT INTO acak_soal (siswa_id, paket_id, posisi, soal_id)
         SELECT $1, $2::bigint, u.posisi, u.soal_id FROM unnest($3::int[], $4::bigint[]) AS u(posisi, soal_id)`,
        [siswaId, paketId, ids.map((_, i) => i), ids]);
}

/**
 * Urutan soal untuk siswa pada paket `bank`: memakai urutan yang sudah tersimpan bila masih sah
 * (semua soal paket ada, posisi 0..n-1); jika belum ada, dibuat (diacak bila `acak`) dan disimpan.
 * Baris siswa dikunci selama proses, jadi login bersamaan dari siswa yang sama selalu mendapat urutan yang sama.
 * Mengembalikan array soal_id menurut posisi.
 */
async function ambilAtauBuatAcak(siswaId, bank, acak) {
    return tx(async c => {
        await pastikanNilai(c, siswaId, bank.id);
        await c.query('SELECT 1 FROM nilai WHERE siswa_id = $1 AND paket_id = $2 FOR UPDATE', [siswaId, bank.id]);   // kunci percobaan ini
        const { rows } = await c.query(
            `SELECT a.posisi, a.soal_id FROM acak_soal a JOIN soal so ON so.id = a.soal_id
             WHERE a.siswa_id = $1 AND a.paket_id = $2 AND so.bank_id = $2 ORDER BY a.posisi`, [siswaId, bank.id]);
        const idsBank = new Set(bank.daftarSoal.map(x => x.id));
        const sah = rows.length === idsBank.size && rows.every((r, i) => r.posisi === i && idsBank.has(r.soal_id));
        if (sah) return rows.map(r => r.soal_id);
        const ids = bank.daftarSoal.map(x => x.id);
        if (acak) acakArray(ids);
        await simpanAcak(c, siswaId, bank.id, ids);
        return ids;
    });
}

// Urutan yang tersimpan untuk siswa pada paket itu: { paketId, ids } dengan ids[posisi] = soal_id; null bila belum ada.
async function getUrutanAcak(c, siswaId, paketId) {
    const { rows } = await c.query(
        `SELECT a.posisi, a.soal_id, so.bank_id FROM acak_soal a JOIN soal so ON so.id = a.soal_id
         WHERE a.siswa_id = $1 AND a.paket_id = $2 ORDER BY a.posisi`, [siswaId, paketId]);
    if (!rows.length) return null;
    const ids = [];
    rows.forEach(r => { ids[r.posisi] = r.soal_id; });
    return { paketId: rows[0].bank_id, ids };
}

// ─── BACKUP / RESTORE (format JSON sama dengan db.json lama) ───
async function exportState() {
    const [{ rows: siswa }, banks, ujian, pengaturan, { rows: [auth] }, { rows: mapel }, { rows: kelas }, { rows: nilai }] = await Promise.all([
        // siswa: bentuk lama (percobaan yang sedang berlaku) — mudah dibaca & kompatibel dengan versi sebelumnya
        pool.query(`SELECT x.*, a.data AS jawaban_autosave,
                    (SELECT jsonb_build_object('paketId', x.paket_id, 'ids', jsonb_agg(ac.soal_id ORDER BY ac.posisi))
                     FROM acak_soal ac WHERE ac.siswa_id = x.id AND ac.paket_id = x.paket_id HAVING count(*) > 0) AS urutan_soal
                    FROM (${SISWA_SELECT}) x
                    LEFT JOIN jawaban_autosave a ON a.siswa_id = x.id AND a.paket_id = x.paket_id ORDER BY x.created_at, x.id`),
        getAllBanks(), getUjian(), getPengaturan(),
        pool.query('SELECT password, is_set FROM admin_auth WHERE id = 1'),
        pool.query('SELECT nama FROM mapel ORDER BY id'),
        pool.query('SELECT nama FROM kelas ORDER BY id'),
        // nilai: SEMUA percobaan (siswa × paket) lengkap dengan jawaban, autosave, dan urutan soal
        pool.query(`SELECT n.*,
                    COALESCE((SELECT jsonb_object_agg(j.nomor::text, j.jawaban) FROM jawaban j
                              WHERE j.siswa_id = n.siswa_id AND j.paket_id = n.paket_id), '{}'::jsonb) AS jawaban_siswa,
                    a.data AS jawaban_autosave,
                    (SELECT jsonb_build_object('paketId', n.paket_id, 'ids', jsonb_agg(ac.soal_id ORDER BY ac.posisi))
                     FROM acak_soal ac WHERE ac.siswa_id = n.siswa_id AND ac.paket_id = n.paket_id HAVING count(*) > 0) AS urutan_soal
                    FROM nilai n LEFT JOIN jawaban_autosave a ON a.siswa_id = n.siswa_id AND a.paket_id = n.paket_id
                    ORDER BY n.created_at, n.siswa_id, n.paket_id`)
    ]);
    return {
        adminAuth: { password: auth.password, isSet: auth.is_set },
        siswa: siswa.map(r => {
            const s = mapSiswa(r);
            if (r.urutan_soal) s.urutanSoal = r.urutan_soal;
            return s;
        }),
        mapel: mapel.map(m => m.nama),   // termasuk mapel yang belum dipakai paket mana pun
        kelas: kelas.map(k => k.nama),   // termasuk kelas yang belum dipakai siapa pun
        nilai: nilai.map(r => {
            const n = {
                siswaId: r.siswa_id, paketId: r.paket_id, status: r.status,
                nilaiOtomatis: r.nilai_otomatis, nilaiEsai: r.nilai_esai, totalNilai: r.total_nilai, na: r.na,
                bobotPG: r.bobot_pg, bobotEsai: r.bobot_esai, pelanggaran: r.pelanggaran, logPelanggaran: r.log_pelanggaran || [],
                selesaiOtomatis: r.selesai_otomatis, ujianMulai: r.ujian_mulai,
                selesaiPada: r.selesai_pada ? new Date(r.selesai_pada).toISOString() : null,
                dibuatPada: r.created_at ? new Date(r.created_at).toISOString() : null,
                jawabanSiswa: r.jawaban_siswa || {}
            };
            if (r.jawaban_autosave) n.jawabanAutoSave = r.jawaban_autosave;
            if (r.urutan_soal) n.urutanSoal = r.urutan_soal;
            return n;
        }),
        bankSoal: banks,
        ujian, pengaturan
    };
}

/**
 * Mengganti seluruh data dengan isi `state` (format db.json lama).
 * opts.keepAdmin / opts.keepPengaturan: pertahankan nilai yang sedang berjalan.
 */
async function importState(state, opts = {}) {
    if (!state || !Array.isArray(state.siswa) || !Array.isArray(state.bankSoal) || !state.ujian) {
        throw new Error('Format backup tidak valid');
    }
    return tx(async c => {
        await c.query('TRUNCATE acak_soal, jawaban, jawaban_autosave, nilai, siswa, soal, ujian_aktif_paket, bank_soal, mapel, kelas RESTART IDENTITY CASCADE');

        // Daftar mapel dari backup (opsional; backup lama tidak punya) — dibuat lebih dulu agar mapel
        // yang belum dipakai paket tidak hilang. Mapel dari paket dibuat otomatis di bawah.
        if (Array.isArray(state.mapel)) {
            for (const nama of state.mapel) if (typeof nama === 'string') await getOrCreateMapel(c, nama);
        }
        if (Array.isArray(state.kelas)) {
            for (const nama of state.kelas) if (typeof nama === 'string') await getOrCreateKelas(c, nama);
        }
        const bankIds = new Set();
        const idSoalBaru = new Map();   // id soal di backup → id soal baru (untuk memulihkan urutan acak siswa)
        for (const b of state.bankSoal) {
            const id = Number(b.id);
            if (!Number.isFinite(id) || bankIds.has(id)) continue;
            bankIds.add(id);
            const mapelId = await getOrCreateMapel(c, b.mapel);
            const kelasId = await getOrCreateKelas(c, b.kelas, { wajib: true });
            await c.query('INSERT INTO bank_soal (id, mapel_id, kelas_id) VALUES ($1, $2, $3)', [id, mapelId, kelasId]);
            const daftar = Array.isArray(b.daftarSoal) ? b.daftarSoal : [];
            await insertSoalList(c, id, daftar);
            const { rows: baru } = await c.query('SELECT id, urut FROM soal WHERE bank_id = $1', [id]);
            const perUrut = new Map(baru.map(x => [x.urut, x.id]));
            daftar.forEach((so, i) => { if (so && so.id !== undefined && so.id !== null) idSoalBaru.set(String(so.id), perUrut.get(i)); });
        }

        const u = state.ujian;
        await c.query(
            `UPDATE ujian_config SET durasi=$1, tampilkan_nilai=$2, max_pelanggaran=$3, pesan_pelanggaran=$4,
                deteksi_pelanggaran=$5, alarm_type=$6, alarm_durasi=$7, acak_soal=$8, durasi_per_paket=$9, durasi_per_soal=$10 WHERE id=1`,
            [
                Number(u.durasi) || 60, u.tampilkanNilai !== false, Number(u.maxPelanggaran) || 3,
                u.pesanPelanggaran || 'Anda terdeteksi berpindah tab atau aplikasi. Ujian Anda dihentikan.',
                u.deteksiPelanggaran !== false, u.alarmType || 'beep', Number(u.alarmDurasi) || 3000,
                !!u.acakSoal, !!u.durasiPerPaket, Math.max(0, Math.min(3600, Math.round(Number(u.durasiPerSoal) || 0)))
            ]
        );
        const seenKelas = new Set();
        let aktifSkipped = 0;
        for (const a of (u.aktifPaket || [])) {
            if (!bankIds.has(Number(a.paketId)) || !String(a.kelas || '').replace(/[<>]/g, '').trim()) { aktifSkipped++; continue; }
            const kelasId = await getOrCreateKelas(c, a.kelas, { wajib: true });
            if (seenKelas.has(kelasId)) { aktifSkipped++; continue; }
            seenKelas.add(kelasId);
            await c.query(
                'INSERT INTO ujian_aktif_paket (paket_id, kelas_id, bobot_pg, bobot_esai, durasi) VALUES ($1,$2,$3,$4,$5)',
                [Number(a.paketId), kelasId, a.bobotPG !== undefined ? Number(a.bobotPG) : 60,
                    a.bobotEsai !== undefined ? Number(a.bobotEsai) : 40, a.durasi ? Number(a.durasi) : null]
            );
        }

        if (!opts.keepPengaturan && state.pengaturan) {
            const p = state.pengaturan;
            await c.query(
                `UPDATE pengaturan SET nama_sekolah=$1, nama_aplikasi=$2, ukuran_sekolah=$3, ukuran_aplikasi=$4,
                    tema=$5, tema_login=$6, layout_login=$7 WHERE id=1`,
                [p.namaSekolah || '', p.namaAplikasi || '', Number(p.ukuranSekolah) || 18, Number(p.ukuranAplikasi) || 13,
                    p.tema || 'green', p.temaLogin || 'green', p.layoutLogin || 'modern']
            );
        }
        if (!opts.keepAdmin && state.adminAuth) {
            await c.query('UPDATE admin_auth SET password=$1, is_set=$2 WHERE id=1',
                [state.adminAuth.password || '', !!state.adminAuth.isSet]);
        }

        // --- siswa (identitas saja) ---
        const ids = new Set(), usernames = new Set();
        const cacheKelas = new Map();   // nama (huruf kecil) → id, agar tidak query berulang untuk ribuan siswa
        let siswaAdded = 0, siswaSkipped = 0;
        for (const s of state.siswa) {
            const username = String(s.username || '').trim();
            const id = String(s.id || (Date.now().toString() + Math.random().toString(36).slice(2, 6)));
            if (!username || ids.has(id) || usernames.has(username)) { siswaSkipped++; continue; }
            ids.add(id); usernames.add(username);
            s.__id = id;
            const kunciKelas = String(s.kelas || '').trim().toLowerCase();
            if (kunciKelas && !cacheKelas.has(kunciKelas)) cacheKelas.set(kunciKelas, await getOrCreateKelas(c, s.kelas));
            await c.query('INSERT INTO siswa (id, username, nama, kelas_id) VALUES ($1,$2,$3,$4)',
                [id, username, String(s.nama || ''), kunciKelas ? cacheKelas.get(kunciKelas) : null]);
            siswaAdded++;
        }

        // --- nilai: satu baris per siswa per paket ---
        // Backup baru punya daftar `nilai` (semua paket). Backup lama / db.json tidak punya: percobaan
        // diturunkan dari data di baris siswa (status, nilai, paketId, urutan soal, dst).
        const percobaan = [];
        if (Array.isArray(state.nilai)) {
            for (const n of state.nilai) percobaan.push({ ...n, siswaId: String(n.siswaId) });
        } else {
            const kunci = x => String(x || '').trim().toLowerCase();
            const aktifPerKelas = new Map((u.aktifPaket || []).map(a => [kunci(a.kelas), a]));
            for (const s of state.siswa) {
                if (!s.__id) continue;
                const urut = s.urutanSoal && Array.isArray(s.urutanSoal.ids) && s.urutanSoal.ids.length ? s.urutanSoal : null;
                const adaJejak = (s.status && s.status !== 'Belum') || s.ujianMulai || Number(s.pelanggaran) > 0 || s.paketId || urut || s.jawabanAutoSave;
                if (!adaJejak) continue;
                const aktif = aktifPerKelas.get(kunci(s.kelas));
                const paketId = Number(s.paketId || (urut && urut.paketId) || (aktif && aktif.paketId));
                if (!Number.isFinite(paketId) || paketId <= 0) { percobaan.push(null); continue; }   // paket tidak diketahui
                const cocok = aktif && Number(aktif.paketId) === paketId;
                percobaan.push({
                    siswaId: s.__id, paketId, status: s.status, nilaiOtomatis: s.nilaiOtomatis, nilaiEsai: s.nilaiEsai,
                    totalNilai: s.totalNilai, na: s.na, bobotPG: cocok ? aktif.bobotPG : null, bobotEsai: cocok ? aktif.bobotEsai : null,
                    pelanggaran: s.pelanggaran, logPelanggaran: s.logPelanggaran, selesaiOtomatis: s.selesaiOtomatis,
                    ujianMulai: s.ujianMulai, jawabanSiswa: s.jawabanSiswa, jawabanAutoSave: s.jawabanAutoSave, urutanSoal: s.urutanSoal
                });
            }
        }
        let nilaiAdded = 0, nilaiSkipped = 0, jawabanAdded = 0;
        for (const n of percobaan) {
            const paketId = n ? Number(n.paketId) : NaN;
            if (!n || !ids.has(n.siswaId) || !Number.isFinite(paketId) || paketId <= 0) { nilaiSkipped++; continue; }
            const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
            const waktu = v => { const t = v ? new Date(v) : null; return t && !isNaN(t) ? t.toISOString() : null; };
            const r = await c.query(
                `INSERT INTO nilai (siswa_id, paket_id, status, nilai_otomatis, nilai_esai, total_nilai, na, bobot_pg, bobot_esai,
                                    pelanggaran, log_pelanggaran, selesai_otomatis, ujian_mulai, selesai_pada, created_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, COALESCE($15::timestamptz, now()))
                 ON CONFLICT DO NOTHING`,
                [n.siswaId, paketId, n.status || 'Belum', num(n.nilaiOtomatis), num(n.nilaiEsai), num(n.totalNilai), num(n.na),
                    n.bobotPG === null || n.bobotPG === undefined ? null : num(n.bobotPG),
                    n.bobotEsai === null || n.bobotEsai === undefined ? null : num(n.bobotEsai),
                    num(n.pelanggaran), JSON.stringify(Array.isArray(n.logPelanggaran) ? n.logPelanggaran : []),
                    !!n.selesaiOtomatis, n.ujianMulai ? Number(n.ujianMulai) : null, waktu(n.selesaiPada), waktu(n.dibuatPada)]);
            if (!r.rowCount) { nilaiSkipped++; continue; }   // pasangan (siswa, paket) ganda
            nilaiAdded++;
            jawabanAdded += await simpanJawaban(c, n.siswaId, paketId, n.jawabanSiswa);
            if (n.jawabanAutoSave && typeof n.jawabanAutoSave === 'object') {
                await c.query('INSERT INTO jawaban_autosave (siswa_id, paket_id, data) VALUES ($1, $2, $3)', [n.siswaId, paketId, JSON.stringify(n.jawabanAutoSave)]);
            }
            // Urutan acak: id soal di backup dipetakan ke id soal baru; bila ada yang tak cocok, dibuat ulang saat login
            if (n.urutanSoal && Array.isArray(n.urutanSoal.ids) && n.urutanSoal.ids.length) {
                const baru = n.urutanSoal.ids.map(x => idSoalBaru.get(String(x)));
                if (baru.every(x => x !== undefined)) await simpanAcak(c, n.siswaId, paketId, baru);
            }
        }
        return { siswa: siswaAdded, nilai: nilaiAdded, nilaiSkipped, jawaban: jawabanAdded, siswaSkipped, bank: bankIds.size, aktifSkipped };
    });
}

// Pesan ramah untuk kegagalan koneksi umum (tanpa menampilkan user/password). null bila bukan error koneksi.
function pesanKoneksi(e) {
    let tujuan = '(DATABASE_URL tidak valid)', namaDb = '';
    try {
        const u = new URL(process.env.DATABASE_URL);
        namaDb = decodeURIComponent(u.pathname.replace(/^\//, ''));
        tujuan = u.hostname + ':' + (u.port || 5432) + '/' + namaDb;
    } catch (_) {}
    const kode = (e && e.code) || '';
    const anak = (e && Array.isArray(e.errors)) ? e.errors.map(x => x && x.code) : [];   // AggregateError (localhost → ::1 & 127.0.0.1)
    if (kode === 'ECONNREFUSED' || anak.includes('ECONNREFUSED')) return 'PostgreSQL tidak dapat dihubungi di ' + tujuan + '. Pastikan PostgreSQL sudah berjalan dan host/port di .env benar.';
    if (kode === 'ENOTFOUND') return 'Host PostgreSQL tidak ditemukan (' + tujuan + '). Periksa DATABASE_URL di .env.';
    if (kode === '28P01') return 'Login ke PostgreSQL ditolak (user atau password salah). Periksa DATABASE_URL di .env.';
    if (kode === '3D000') return 'Database "' + namaDb + '" belum ada. Buat dengan: npm run setup-db';
    return null;
}

// Tutup koneksi database. Dipakai saat shutdown dan oleh scripts/*.
async function close() {
    await pool.end();
}

module.exports = {
    close, pesanKoneksi,
    pool, query, tx, migrate, resetTabel,
    mapSiswa, getSiswaList, getSiswaById, getSiswaByUsername, getNilaiList, getNilaiRow, getNilaiSaatIni, resolveNilai, pastikanNilai, simpanJawaban, ambilAtauBuatAcak, getUrutanAcak, getOrCreateKelas, getUjian, getPengaturan, getAllBanks, getBank, createBank,
    exportState, importState
};
