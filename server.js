// server.js — CBT Online (PostgreSQL)
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const mammoth = require('mammoth');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const http = require('http');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const db = require('./db');

const app = express();
app.disable('x-powered-by');
const upload = multer({ dest: 'uploads/', limits: { fileSize: 20 * 1024 * 1024 } });
app.use(express.json({ limit: '50mb' }));
app.use(cookieParser());

const imagesDir = path.join(__dirname, 'public', 'images');
if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// ─── HELPER ──────────────────────────────────────────────────────────────────
class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}
// Bungkus handler async: HttpError → pesan ke klien; error lain → dicatat, klien dapat pesan generik
const h = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
        if (e instanceof HttpError) return res.status(e.status).json({ success: false, message: e.message });
        console.error(req.method + ' ' + req.path + ' →', e);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
    }
};
const rm = p => { try { fs.unlinkSync(p); } catch (e) {} };

// ─── AUTH ADMIN (sesi disimpan di PostgreSQL) ────────────────────────────────
const SESSION_MS = 8 * 60 * 60 * 1000;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const LEGACY_SALT = 'cbt_salt_2026';

function hashPassword(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function safeEqualHex(a, b) {
    const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function verifyPassword(pw, stored) {
    if (!stored) return false;
    if (stored.startsWith('scrypt$')) {
        const [, salt, hash] = stored.split('$');
        return safeEqualHex(crypto.scryptSync(pw, salt, 64).toString('hex'), hash);
    }
    return safeEqualHex(sha256(pw + LEGACY_SALT), stored); // format lama (dimigrasi saat login berhasil)
}

async function startSession(res) {
    const token = crypto.randomBytes(32).toString('hex');
    await db.query('DELETE FROM admin_session WHERE expires_at < now()');
    await db.query("INSERT INTO admin_session (token_hash, expires_at) VALUES ($1, now() + $2 * interval '1 millisecond')", [sha256(token), SESSION_MS]);
    res.cookie('admin_token', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS });
}
async function isAdmin(req) {
    const token = req.cookies && req.cookies.admin_token;
    if (!token || typeof token !== 'string') return false;
    const { rowCount } = await db.query('SELECT 1 FROM admin_session WHERE token_hash = $1 AND expires_at > now()', [sha256(token)]);
    return rowCount > 0;
}
async function requireAdminAuth(req, res, next) {
    try {
        if (await isAdmin(req)) return next();
        if (req.headers.accept && req.headers.accept.includes('text/html')) return res.redirect('/admin-login.html');
        res.status(401).json({ success: false, message: 'Unauthorized', redirect: '/admin-login.html' });
    } catch (e) { next(e); }
}

// Pembatasan percobaan login admin (per IP)
const loginFails = new Map();
function loginBlocked(ip) {
    const f = loginFails.get(ip);
    if (!f) return false;
    if (Date.now() > f.reset) { loginFails.delete(ip); return false; }
    return f.count >= 10;
}
function loginFailed(ip) {
    const f = loginFails.get(ip);
    if (!f || Date.now() > f.reset) loginFails.set(ip, { count: 1, reset: Date.now() + 5 * 60 * 1000 });
    else f.count++;
}

// ─── HALAMAN ─────────────────────────────────────────────────────────────────
// Halaman admin tidak boleh dilayani lewat express.static tanpa login
app.get(['/admin.html', '/admin_fix.html'], requireAdminAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', req.path)));
app.use(express.static('public'));
app.get('/admin-login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-login.html')));
app.get('/admin', requireAdminAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/ujian', (req, res) => res.sendFile(path.join(__dirname, 'public', 'ujian.html')));

// ─── ENDPOINT AUTH ADMIN ─────────────────────────────────────────────────────
app.post('/login-admin', h(async (req, res) => {
    const password = (req.body.password || '').toString();
    if (loginBlocked(req.ip)) return res.json({ success: false, message: 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.' });

    const { rows: [auth] } = await db.query('SELECT password FROM admin_auth WHERE id = 1');

    // Pertama kali: set password
    if (!auth.password) {
        if (password.length < 6) return res.json({ success: false, message: 'Password minimal 6 karakter' });
        const { rowCount } = await db.query("UPDATE admin_auth SET password = $1, is_set = true WHERE id = 1 AND password = ''", [hashPassword(password)]);
        if (!rowCount) return res.json({ success: false, message: 'Password sudah diset, silakan login ulang.' });
        await startSession(res);
        return res.json({ success: true, message: 'Password admin berhasil diset' });
    }

    if (!verifyPassword(password, auth.password)) {
        loginFailed(req.ip);
        return res.json({ success: false, message: 'Password salah' });
    }
    loginFails.delete(req.ip);
    if (!auth.password.startsWith('scrypt$')) {
        await db.query('UPDATE admin_auth SET password = $1 WHERE id = 1', [hashPassword(password)]);
    }
    await startSession(res);
    res.json({ success: true });
}));

app.post('/logout-admin', h(async (req, res) => {
    const token = req.cookies && req.cookies.admin_token;
    if (token) await db.query('DELETE FROM admin_session WHERE token_hash = $1', [sha256(token)]);
    res.clearCookie('admin_token');
    res.json({ success: true });
}));

app.get('/check-admin-auth', h(async (req, res) => res.json({ authenticated: await isAdmin(req) })));

app.get('/admin-auth-status', h(async (req, res) => {
    const { rows: [a] } = await db.query('SELECT is_set FROM admin_auth WHERE id = 1');
    res.json({ isSet: !!a.is_set });
}));

// ─── LOGIKA SOAL & PENILAIAN (disamakan dengan ujian.html) ───────────────────
function normalizeKunci(raw) {
    if (!raw) return '';
    let cleaned = raw.toString().replace(/^KUNCI\s*[:\s]+/i, '').trim();
    const upper = cleaned.toUpperCase().replace(/\s+/g, '');
    if (upper === 'ESAI' || upper === 'ESAY') return 'ESAI';
    cleaned = cleaned.replace(/\s*,\s*/g, ',');
    cleaned = cleaned.replace(/[^A-E0-9,\-]/g, '');
    return cleaned.toUpperCase();
}

function detectType(soal) {
    const kunci = normalizeKunci(soal.kunci);
    const konten = (soal.konten || '').toString();
    const tipe = (soal.tipe || '').toString().toUpperCase().trim();
    if (kunci === 'ESAI') return 'ESAI';
    if (tipe === 'MENJODOHKAN') return 'MENJODOHKAN';
    if (/^\d+-[A-E](,\d+-[A-E])+$/i.test(kunci)) return 'MENJODOHKAN';
    if (konten.indexOf('|') !== -1) {
        const parts = konten.split('|').map(p => p.trim()).filter(p => p.length > 0);
        if (parts.length >= 3 && (soal.pilihan || []).length >= 2) return 'MENJODOHKAN';
    }
    if (kunci.includes(',')) {
        const parts = kunci.split(',').filter(Boolean);
        if (parts.every(p => /^[A-E]$/i.test(p)) && parts.length >= 2 && parts.length <= 5) return 'KOMPLEKS';
    }
    return 'PG';
}

function parseMatchingKey(kunci) {
    const map = {};
    if (!kunci) return map;
    kunci.split(',').forEach(part => {
        const m = part.trim().match(/^(\d+)-([A-E])$/i);
        if (m) map[Number(m[1])] = m[2].toUpperCase();
    });
    return map;
}

// Menilai satu jawaban. Hasil: { tipe, esai, answered, benar }
function gradeAnswer(soal, jawaban) {
    const tipe = detectType(soal);
    const kunci = normalizeKunci(soal.kunci);
    if (tipe === 'ESAI') return { tipe, esai: true, answered: !!jawaban, benar: false };
    if (tipe === 'MENJODOHKAN') {
        const kunciMap = parseMatchingKey(kunci);
        const kunciCount = Object.keys(kunciMap).length;
        if (jawaban && typeof jawaban === 'object' && !Array.isArray(jawaban)) {
            const keys = Object.keys(jawaban).map(Number);
            let allCorrect = true, any = false;
            keys.forEach(k => {
                const ua = String(jawaban[k] || '').toUpperCase().trim();
                if (ua) any = true;
                if (ua !== (kunciMap[k] || '')) allCorrect = false;
            });
            return { tipe, answered: any, benar: allCorrect && any && keys.length >= kunciCount };
        }
        return { tipe, answered: false, benar: false };
    }
    const js = String(jawaban || '').toUpperCase().trim().replace(/[\s,]/g, '');
    const ks = kunci.replace(/[\s,]/g, '').toUpperCase();
    return { tipe, answered: !!js, benar: !!js && js === ks };
}

// Skor PG (0–100) dari jawaban berindeks urutan ASLI paket
function hitungNilaiPG(daftarSoal, jawabanAsli) {
    let benar = 0, esai = 0;
    daftarSoal.forEach((soal, i) => {
        const g = gradeAnswer(soal, jawabanAsli[i]);
        if (g.esai) esai++; else if (g.benar) benar++;
    });
    const totalPG = daftarSoal.length - esai;
    return totalPG > 0 ? Math.round((benar / totalPG) * 100) : 0;
}

/**
 * Klien mengirim jawaban berindeks menurut urutan soal yang DIA terima (bisa diacak).
 * Fungsi ini memetakannya kembali ke urutan asli paket, supaya review/analisis/koreksi
 * esai di admin menunjuk soal yang benar.
 */
function petakanJawaban(jawabanKlien, urutan, bank) {
    const out = {};
    if (!jawabanKlien || typeof jawabanKlien !== 'object') return out;
    const idToIdx = new Map(bank.daftarSoal.map((s, i) => [s.id, i]));
    const ids = urutan && urutan.paketId === bank.id && Array.isArray(urutan.ids) ? urutan.ids : null;
    Object.keys(jawabanKlien).forEach(k => {
        const pos = Number(k);
        if (!Number.isInteger(pos) || pos < 0) return;
        let bankIdx;
        if (ids) bankIdx = idToIdx.get(ids[pos]);
        else bankIdx = pos < bank.daftarSoal.length ? pos : undefined;
        if (bankIdx === undefined) return;
        let v = jawabanKlien[k];
        if (v === null || v === undefined || v === '') return;
        if (typeof v === 'string') v = v.slice(0, 20000);
        out[bankIdx] = v;
    });
    return out;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ─── GET ─────────────────────────────────────────────────────────────────────
app.get('/get-ujian', h(async (req, res) => res.json(await db.getUjian())));
app.get('/get-pengaturan', h(async (req, res) => res.json(await db.getPengaturan())));
app.get('/get-siswa', requireAdminAuth, h(async (req, res) => {
    res.json(await db.getSiswaList());
}));
// Semua percobaan ujian (siswa × paket) — riwayat nilai lengkap. Filter opsional: ?siswaId=..&paketId=..
app.get('/get-nilai', requireAdminAuth, h(async (req, res) => {
    res.json(await db.getNilaiList(db.pool, { siswaId: req.query.siswaId, paketId: req.query.paketId }));
}));
app.get('/get-bank-soal', requireAdminAuth, h(async (req, res) => res.json(await db.getAllBanks())));

// Statistik dashboard: berdasarkan percobaan yang sedang berlaku tiap siswa (view nilai_saat_ini)
const SISWA_STATUS = `WITH x AS (
    SELECT s.id, s.kelas_id, COALESCE(v.status, 'Belum') AS status, COALESCE(v.na, 0) AS na
    FROM siswa s LEFT JOIN nilai_saat_ini v ON v.siswa_id = s.id)`;
app.get('/admin/stats', requireAdminAuth, h(async (req, res) => {
    const [{ rows: [t] }, { rows: kelasRows }] = await Promise.all([
        db.query(`${SISWA_STATUS} SELECT
            (SELECT count(*) FROM siswa)::int AS total,
            (SELECT count(*) FROM bank_soal)::int AS bank,
            (SELECT count(*) FROM ujian_aktif_paket)::int AS aktif,
            count(*) FILTER (WHERE status = 'Selesai')::int AS selesai,
            count(*) FILTER (WHERE status NOT IN ('Selesai','Diblokir'))::int AS belum,
            count(*) FILTER (WHERE status = 'Diblokir')::int AS diblokir,
            avg(na) FILTER (WHERE status = 'Selesai') AS rata,
            count(*) FILTER (WHERE status = 'Selesai' AND na >= 85)::int AS a,
            count(*) FILTER (WHERE status = 'Selesai' AND na >= 70 AND na < 85)::int AS b,
            count(*) FILTER (WHERE status = 'Selesai' AND na >= 55 AND na < 70)::int AS c,
            count(*) FILTER (WHERE status = 'Selesai' AND na < 55)::int AS d
            FROM x`),
        db.query(`${SISWA_STATUS} SELECT COALESCE(k.nama, 'Tanpa Kelas') AS kelas, count(*)::int AS total,
            count(*) FILTER (WHERE x.status = 'Selesai')::int AS selesai,
            avg(x.na) FILTER (WHERE x.status = 'Selesai') AS rata
            FROM x LEFT JOIN kelas k ON k.id = x.kelas_id GROUP BY 1`)
    ]);
    res.json({
        success: true, totalSiswa: t.total, totalBankSoal: t.bank, totalUjianAktif: t.aktif,
        siswaSelesai: t.selesai, siswaBelum: t.belum, siswaDiblokir: t.diblokir,
        rataRataNilai: t.rata !== null ? Number(t.rata).toFixed(2) : 0,
        distribusiNilai: { A: t.a, B: t.b, C: t.c, D: t.d },
        rekapKelas: kelasRows.map(k => ({
            kelas: k.kelas, total: k.total, selesai: k.selesai,
            rata: k.rata !== null ? Number(k.rata).toFixed(2) : 0
        })).sort((a, b) => a.kelas.localeCompare(b.kelas))
    });
}));

app.get('/review-jawaban/:id', requireAdminAuth, h(async (req, res) => {
    // ?paketId= → percobaan pada paket itu (riwayat); tanpa itu → percobaan yang sedang berlaku
    const siswa = await db.getSiswaById(req.params.id, db.pool, req.query.paketId);
    if (!siswa) throw new HttpError(404, 'Siswa tidak ditemukan');
    const bank = await db.getBank(siswa.paketId);
    if (!bank) throw new HttpError(404, 'Paket soal tidak ditemukan');

    const review = bank.daftarSoal.map((soal, idx) => {
        const raw = siswa.jawabanSiswa ? siswa.jawabanSiswa[String(idx)] : null;
        const kunci = normalizeKunci(soal.kunci);
        const g = gradeAnswer(soal, raw);
        const isEsai = g.tipe === 'ESAI', isMJ = g.tipe === 'MENJODOHKAN';
        let jawabanText = '(tidak dijawab)', kunciText = kunci;
        if (isEsai) { jawabanText = raw || '(tidak dijawab)'; kunciText = 'Esai — koreksi manual'; }
        else if (isMJ && raw && typeof raw === 'object') {
            jawabanText = Object.entries(raw).sort((a, b) => +a[0] - +b[0]).map(e => e[0] + '-' + e[1]).join(', ');
        } else if (raw) jawabanText = String(raw);

        let pilihanHtml = '';
        if (soal.pilihan && soal.pilihan.length) {
            // huruf jawaban diambil dari jawaban asli (bukan dari teks "(tidak dijawab)")
            const hurufJawab = (!isMJ && !isEsai && raw && typeof raw !== 'object') ? String(raw).toUpperCase().replace(/[\s,]/g, '') : '';
            const hurufKunci = (!isMJ && !isEsai) ? kunci.replace(/[\s,]/g, '') : '';
            pilihanHtml = soal.pilihan.map((p, i) => {
                const huruf = String.fromCharCode(65 + i);
                const isJawaban = hurufJawab.includes(huruf), isKunci = hurufKunci.includes(huruf);
                let cls = '';
                if (isKunci && isJawaban) cls = 'bg-success text-white';
                else if (isKunci) cls = 'bg-success bg-opacity-25 border border-success';
                else if (isJawaban) cls = 'bg-danger bg-opacity-25 border border-danger';
                return '<span class="badge ' + cls + ' me-1 mb-1" style="font-size:12px">' + huruf + '. ' + esc(p) + '</span>';
            }).join('');
        }
        return { nomor: idx + 1, konten: soal.konten, pilihanHtml, jawaban: jawabanText, kunci: kunciText, benar: g.benar, tipe: g.tipe };
    });
    res.json({ success: true, siswa, review, mapel: bank.mapel, kelas: bank.kelas });
}));

// ─── POST: pengaturan ujian ──────────────────────────────────────────────────
app.post('/simpan-semua-ujian', requireAdminAuth, h(async (req, res) => {
    const { durasi, tampilkanNilai, aktifPaket, acakSoal, durasiPerPaket, durasiPerSoal } = req.body;
    if (!Array.isArray(aktifPaket)) throw new HttpError(400, 'Data tidak valid');
    const kelasSet = new Set();
    for (const item of aktifPaket) {
        const bank = await db.query('SELECT 1 FROM bank_soal WHERE id = $1', [Number(item.paketId) || 0]);
        if (!bank.rowCount) throw new HttpError(400, 'Paket ID ' + item.paketId + ' tidak ditemukan');
        if ((Number(item.bobotPG) || 0) + (Number(item.bobotEsai) || 0) !== 100) throw new HttpError(400, 'Bobot harus 100%');
        const kunciKelas = String(item.kelas || '').replace(/[<>]/g, '').trim().toLowerCase();
        if (!kunciKelas || kelasSet.has(kunciKelas)) throw new HttpError(400, 'Duplikat kelas: ' + item.kelas);
        kelasSet.add(kunciKelas);
    }
    await db.tx(async c => {
        await c.query(
            `UPDATE ujian_config SET durasi = COALESCE($1, durasi), tampilkan_nilai = COALESCE($2, tampilkan_nilai),
                acak_soal = COALESCE($3, acak_soal), durasi_per_paket = COALESCE($4, durasi_per_paket),
                durasi_per_soal = COALESCE($5, durasi_per_soal) WHERE id = 1`,
            [durasi !== undefined ? Math.max(1, Number(durasi) || 60) : null,
                tampilkanNilai !== undefined ? !!tampilkanNilai : null,
                acakSoal !== undefined ? !!acakSoal : null,
                durasiPerPaket !== undefined ? !!durasiPerPaket : null,
                // detik per soal: 0 = nonaktif, selain itu 5–3600 detik
                durasiPerSoal !== undefined ? (Number(durasiPerSoal) > 0 ? Math.min(3600, Math.max(5, Math.round(Number(durasiPerSoal)))) : 0) : null]
        );
        await c.query('DELETE FROM ujian_aktif_paket');
        for (const a of aktifPaket) {
            const kelasId = await db.getOrCreateKelas(c, a.kelas, { wajib: true });
            await c.query('INSERT INTO ujian_aktif_paket (paket_id, kelas_id, bobot_pg, bobot_esai, durasi) VALUES ($1,$2,$3,$4,$5)',
                [Number(a.paketId), kelasId, Number(a.bobotPG) || 0, Number(a.bobotEsai) || 0, a.durasi ? Number(a.durasi) : null]);
        }
    });
    res.json({ success: true });
}));

app.post('/set-tampilkan-nilai', requireAdminAuth, h(async (req, res) => {
    await db.query('UPDATE ujian_config SET tampilkan_nilai = $1 WHERE id = 1', [!!req.body.tampilkanNilai]);
    res.json({ success: true });
}));

// Blokir percobaan yang dimaksud ({paketId} opsional; tanpa itu → percobaan saat ini / paket aktif kelasnya)
app.post('/set-diblokir', requireAdminAuth, h(async (req, res) => {
    const id = String(req.body.userId);
    await db.tx(async c => {
        const { rows: [s] } = await c.query('SELECT id, kelas_id FROM siswa WHERE id = $1', [id]);
        if (!s) return;
        let n = await db.resolveNilai(c, id, req.body.paketId, true);
        if (!n) {   // siswa belum pernah login: buat percobaan pada paket aktif kelasnya, lalu blokir
            const cfg = await db.getUjian(c);
            const aktif = s.kelas_id === null ? undefined : cfg.aktifPaket.find(p => p.kelasId === s.kelas_id);
            if (!aktif) throw new HttpError(400, 'Belum ada ujian aktif untuk kelas siswa ini');
            await db.pastikanNilai(c, id, aktif.paketId);
            n = { paket_id: aktif.paketId };
        }
        await c.query("UPDATE nilai SET status = 'Diblokir' WHERE siswa_id = $1 AND paket_id = $2", [id, n.paket_id]);
    });
    res.json({ success: true });
}));

// Unblock: kembali ke 'Belum' dan hitungan pelanggaran dikembalikan ke 0. Siswa MELANJUTKAN ujian:
// jawaban tersimpan (autosave) dan urutan soal (acak_soal) dipertahankan, ujianMulai TIDAK direset (waktu terus berjalan).
// {paketId} opsional; tanpa itu → percobaan saat ini.
// (Untuk mengulang dari awal gunakan /reset-siswa.)
app.post('/unblock-siswa', requireAdminAuth, h(async (req, res) => {
    const id = String(req.body.id);
    const found = await db.tx(async c => {
        const { rowCount } = await c.query('SELECT 1 FROM siswa WHERE id = $1', [id]);
        if (!rowCount) return false;
        const n = await db.resolveNilai(c, id, req.body.paketId, true);
        if (n) {
            await c.query(
                `UPDATE nilai SET status = 'Belum', nilai_otomatis = 0, nilai_esai = 0, total_nilai = 0, na = 0,
                    bobot_pg = NULL, bobot_esai = NULL, pelanggaran = 0, log_pelanggaran = '[]', selesai_otomatis = false, selesai_pada = NULL
                 WHERE siswa_id = $1 AND paket_id = $2`, [id, n.paket_id]);
        }
        return true;
    });
    if (!found) throw new HttpError(404, 'Siswa tidak ditemukan');
    res.json({ success: true });
}));

app.get('/cek-status-siswa/:userId', h(async (req, res) => {
    const { rows: [v] } = await db.query('SELECT status FROM nilai_saat_ini WHERE siswa_id = $1', [req.params.userId]);
    if (!v) return res.status(404).json({ success: false, status: null });
    res.json({ success: true, status: v.status || 'Belum' });
}));

app.get('/get-sisa-waktu/:userId', h(async (req, res) => {
    const { rows: [s] } = await db.query(
        'SELECT s.kelas_id, v.ujian_mulai FROM siswa s LEFT JOIN nilai_saat_ini v ON v.siswa_id = s.id WHERE s.id = $1', [req.params.userId]);
    if (!s) return res.status(404).json({ success: false });
    if (!s.ujian_mulai) return res.json({ success: true, sisaDetik: null });
    const cfg = await db.getUjian();
    const paket = cfg.aktifPaket.find(p => p.kelasId === s.kelas_id);
    let durasiUjian = cfg.durasi || 60;
    if (cfg.durasiPerPaket && paket && paket.durasi) durasiUjian = paket.durasi;
    const sisaDetik = Math.max(0, Math.floor((durasiUjian * 60 * 1000 - (Date.now() - s.ujian_mulai)) / 1000));
    res.json({ success: true, sisaDetik, berjalanDetik: Math.max(0, (Date.now() - s.ujian_mulai) / 1000), serverTime: Date.now() });
}));

app.post('/update-keamanan', requireAdminAuth, h(async (req, res) => {
    const { maxPelanggaran, pesanPelanggaran, deteksiPelanggaran, alarmType, alarmDurasi } = req.body;
    await db.query(
        `UPDATE ujian_config SET max_pelanggaran = COALESCE($1, max_pelanggaran), pesan_pelanggaran = COALESCE($2, pesan_pelanggaran),
            deteksi_pelanggaran = COALESCE($3, deteksi_pelanggaran), alarm_type = COALESCE($4, alarm_type),
            alarm_durasi = COALESCE($5, alarm_durasi) WHERE id = 1`,
        [maxPelanggaran !== undefined ? Math.max(1, Math.min(20, Number(maxPelanggaran) || 3)) : null,
            pesanPelanggaran !== undefined ? (pesanPelanggaran || '').toString() : null,
            deteksiPelanggaran !== undefined ? !!deteksiPelanggaran : null,
            alarmType !== undefined ? (alarmType || 'beep').toString() : null,
            alarmDurasi !== undefined ? Math.min(10000, Math.max(1000, Number(alarmDurasi) || 3000)) : null]);
    res.json({ success: true });
}));

app.post('/update-tema', requireAdminAuth, h(async (req, res) => {
    const { tema, temaLogin, layoutLogin } = req.body;
    await db.query('UPDATE pengaturan SET tema = COALESCE($1, tema), tema_login = COALESCE($2, tema_login), layout_login = COALESCE($3, layout_login) WHERE id = 1',
        [tema || null, temaLogin || null, layoutLogin || null]);
    res.json({ success: true });
}));

app.post('/update-pengaturan', requireAdminAuth, h(async (req, res) => {
    const b = req.body;
    await db.query(
        `UPDATE pengaturan SET nama_sekolah=$1, nama_aplikasi=$2, ukuran_sekolah=$3, ukuran_aplikasi=$4,
            tema=$5, tema_login=$6, layout_login=$7 WHERE id = 1`,
        [(b.namaSekolah || '').toString(), (b.namaAplikasi || '').toString(),
            Math.max(10, Math.min(40, Number(b.ukuranSekolah) || 18)),
            Math.max(8, Math.min(30, Number(b.ukuranAplikasi) || 13)),
            b.tema || 'green', b.temaLogin || 'green', b.layoutLogin || 'modern']);
    res.json({ success: true });
}));

// ─── SISWA: login, simpan, autosave, pelanggaran ─────────────────────────────
app.post('/login-siswa', h(async (req, res) => {
    const username = (req.body.username || req.body.nis || '').toString().trim();
    if (!username) throw new HttpError(400, 'NIS tidak boleh kosong!');

    const user = await db.getSiswaByUsername(username);
    if (!user) throw new HttpError(404, 'NIS tidak ditemukan!');

    const cfg = await db.getUjian();
    const paketForKelas = user.kelas_id === null ? undefined : cfg.aktifPaket.find(p => p.kelasId === user.kelas_id);
    if (!paketForKelas) throw new HttpError(400, 'Belum ada ujian aktif untuk kelas ' + user.kelas);
    const paketId = paketForKelas.paketId;

    // Status berlaku PER PAKET (tabel nilai): selesai di paket lain tidak menghalangi paket yang aktif sekarang
    const sebelum = await db.getNilaiRow(db.pool, user.id, paketId);
    if (sebelum && sebelum.status === 'Selesai') throw new HttpError(403, 'Anda sudah mengerjakan ujian ini!');
    if (sebelum && sebelum.status === 'Diblokir') throw new HttpError(403, 'Ujian Anda diblokir karena pelanggaran. Hubungi admin.');

    const paketSoal = await db.getBank(paketId);
    if (!paketSoal) throw new HttpError(400, 'Paket soal tidak ditemukan');
    if (!paketSoal.daftarSoal.length) throw new HttpError(400, 'Paket soal kosong!');

    let durasiUjian = cfg.durasi || 60;
    if (cfg.durasiPerPaket && paketForKelas.durasi) durasiUjian = paketForKelas.durasi;

    // Percobaan dibuat saat login pertama; timer di sisi server: ujian_mulai diisi sekali saja (atomik)
    const now = Date.now();
    const { rows: [m] } = await db.query(
        `INSERT INTO nilai (siswa_id, paket_id, ujian_mulai) VALUES ($1, $2, $3)
         ON CONFLICT (siswa_id, paket_id) DO UPDATE SET ujian_mulai = COALESCE(nilai.ujian_mulai, EXCLUDED.ujian_mulai)
         RETURNING ujian_mulai, status, pelanggaran`, [user.id, paketId, now]);
    if (m.status === 'Selesai') throw new HttpError(403, 'Anda sudah mengerjakan ujian ini!');   // selesai bersamaan dari perangkat lain
    if (m.status === 'Diblokir') throw new HttpError(403, 'Ujian Anda diblokir karena pelanggaran. Hubungi admin.');
    const ujianMulai = m.ujian_mulai;
    const sisaDetik = Math.max(0, Math.floor((durasiUjian * 60 * 1000 - (now - ujianMulai)) / 1000));
    if (sisaDetik <= 0) {
        await db.query("UPDATE nilai SET status = 'Selesai', selesai_otomatis = true, selesai_pada = now() WHERE siswa_id = $1 AND paket_id = $2", [user.id, paketId]);
        throw new HttpError(403, 'Waktu ujian Anda sudah habis!');
    }

    // Urutan soal milik siswa pada paket ini (tabel acak_soal): dibuat sekali (acak jika diaktifkan), dipakai ulang bila login lagi
    const byId = new Map(paketSoal.daftarSoal.map(s => [s.id, s]));
    const urutanIds = await db.ambilAtauBuatAcak(user.id, paketSoal, cfg.acakSoal);
    const daftarSoal = urutanIds.map(id => byId.get(id));

    res.json({
        success: true,
        user: await db.getSiswaById(user.id, db.pool, paketId),
        config: {
            aktifId: paketId, durasi: durasiUjian,
            tampilkanNilai: cfg.tampilkanNilai !== false,
            durasiPerSoal: Number(cfg.durasiPerSoal) || 0,   // detik; 0 = siswa bebas berpindah soal
            bobotPG: paketForKelas.bobotPG ?? 60, bobotEsai: paketForKelas.bobotEsai ?? 40
        },
        sisaDetik, ujianMulai,
        soal: daftarSoal,
        mapelAsli: paketSoal.mapel,
        security: {
            maxPelanggaran: Number(cfg.maxPelanggaran) || 3,
            pesanPelanggaran: cfg.pesanPelanggaran,
            pelanggaranSaatIni: m.pelanggaran || 0,
            deteksiPelanggaran: cfg.deteksiPelanggaran !== false,
            alarmType: cfg.alarmType || 'beep',
            alarmDurasi: cfg.alarmDurasi || 3000
        }
    });
}));

app.post('/simpan-hasil', h(async (req, res) => {
    const { userId, detailJawaban, paketId } = req.body;
    if (!userId) throw new HttpError(400, 'userId tidak boleh kosong. Silakan login kembali.');

    await db.tx(async c => {
        const { rows: [s] } = await c.query('SELECT id, kelas_id FROM siswa WHERE id = $1 FOR UPDATE', [String(userId)]);
        if (!s) throw new HttpError(404, 'Data siswa tidak ditemukan. Kemungkinan sesi login sudah berakhir. Silakan hubungi pengawas.');
        // Percobaan: paket yang dikirim klien HANYA bila siswa memang sudah punya percobaan di paket itu
        // (tidak bisa memilih paket sembarang); jika tidak ada → percobaan yang sedang berlaku.
        const n = await db.resolveNilai(c, s.id, paketId, true);
        if (n && n.status === 'Diblokir') throw new HttpError(403, 'Siswa diblokir');
        if (n && n.status === 'Selesai') return; // sudah tersimpan (kirim ganda) — jangan ditimpa

        const cfg = await db.getUjian(c);
        const aktif = s.kelas_id === null ? undefined : cfg.aktifPaket.find(p => p.kelasId === s.kelas_id);
        const effPaketId = (n && n.paket_id) || (aktif && aktif.paketId) || Number(paketId);
        const bank = await db.getBank(effPaketId, c);
        if (!bank) throw new HttpError(400, 'Paket soal tidak ditemukan. Hubungi pengawas.');
        if (!n) await db.pastikanNilai(c, s.id, bank.id);

        const urutan = await db.getUrutanAcak(c, s.id, bank.id);   // urutan soal yang diterima siswa (tabel acak_soal)
        const jawabanAsli = petakanJawaban(detailJawaban, urutan, bank);
        const pg = hitungNilaiPG(bank.daftarSoal, jawabanAsli);
        // Bobot disimpan bersama nilai, supaya koreksi esai di kemudian hari memakai bobot yang sama
        const cfgPaket = s.kelas_id === null ? undefined : cfg.aktifPaket.find(p => p.paketId === bank.id && p.kelasId === s.kelas_id);
        const bPG = cfgPaket ? Number(cfgPaket.bobotPG ?? 60) : 60;
        const bEsai = cfgPaket ? Number(cfgPaket.bobotEsai ?? 40) : 40;
        const na = pg * bPG / 100;

        await c.query(
            `UPDATE nilai SET status = 'Selesai', nilai_otomatis = $3, total_nilai = $3, nilai_esai = 0, na = $4,
                bobot_pg = $5, bobot_esai = $6, selesai_otomatis = false, selesai_pada = now()
             WHERE siswa_id = $1 AND paket_id = $2`,
            [s.id, bank.id, pg, na, bPG, bEsai]);
        await db.simpanJawaban(c, s.id, bank.id, jawabanAsli);
    });
    res.json({ success: true });
}));

app.post('/autosave', h(async (req, res) => {
    const { userId, jawaban } = req.body;
    if (!userId || !jawaban || typeof jawaban !== 'object') return res.status(400).json({ success: false });
    // Hanya selama ujian berjalan (Belum) atau saat baru diblokir (Diblokir: simpan jawaban terakhir agar bisa dilanjutkan
    // setelah blokir dibuka); tidak bisa mengubah hasil yang sudah selesai
    await db.query(
        `INSERT INTO jawaban_autosave (siswa_id, paket_id, data)
         SELECT v.siswa_id, v.paket_id, $2::jsonb FROM nilai_saat_ini v
         WHERE v.siswa_id = $1 AND v.status IN ('Belum', 'Diblokir') AND v.paket_id IS NOT NULL
         ON CONFLICT (siswa_id, paket_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [String(userId), JSON.stringify(jawaban)]);
    res.json({ success: true });
}));

// Jawaban cadangan (autosave) percobaan yang sedang berjalan: dipakai halaman ujian saat dibuka/refresh/login ulang
app.get('/ambil-autosave/:userId', h(async (req, res) => {
    const { rows: [r] } = await db.query(
        `SELECT a.data FROM nilai_saat_ini v
         LEFT JOIN jawaban_autosave a ON a.siswa_id = v.siswa_id AND a.paket_id = v.paket_id
         WHERE v.siswa_id = $1 AND v.status = 'Belum' AND v.paket_id IS NOT NULL`, [String(req.params.userId)]);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, jawaban: (r && r.data && typeof r.data === 'object' && !Array.isArray(r.data)) ? r.data : {} });
}));

// Nilai esai untuk satu percobaan ({paketId} opsional; tanpa itu → percobaan saat ini)
app.post('/update-nilai-esai', requireAdminAuth, h(async (req, res) => {
    const { id, nilaiEsai, paketId } = req.body;
    const n = await db.resolveNilai(db.pool, String(id), paketId);
    if (n === undefined) throw new HttpError(404, 'Siswa tidak ditemukan');
    if (!n) throw new HttpError(404, 'Siswa belum mengikuti ujian ini');
    const { rows: [s] } = await db.query('SELECT kelas_id FROM siswa WHERE id = $1', [String(id)]);
    const cfg = await db.getUjian();
    const pg = Number(n.nilai_otomatis) || 0;
    const esai = Math.min(100, Math.max(0, Number(nilaiEsai) || 0));
    // bobot yang berlaku saat hasil dikirim; (data lama tanpa catatan bobot → bobot paket aktif, lalu 60/40)
    const aktif = cfg.aktifPaket.find(p => p.paketId == n.paket_id && p.kelasId === s.kelas_id);
    const bPG = n.bobot_pg ?? (aktif ? Number(aktif.bobotPG ?? 60) : 60);
    const bEsai = n.bobot_esai ?? (aktif ? Number(aktif.bobotEsai ?? 40) : 40);
    const na = (pg * bPG / 100) + (esai * bEsai / 100);
    await db.query('UPDATE nilai SET nilai_esai = $3, total_nilai = $4, na = $5 WHERE siswa_id = $1 AND paket_id = $2',
        [String(id), n.paket_id, esai, pg + esai, na]);
    res.json({ success: true });
}));

app.post('/log-pelanggaran', h(async (req, res) => {
    const userId = String(req.body.userId || '');
    const { rows: [v] } = await db.query('SELECT status, pelanggaran, paket_id FROM nilai_saat_ini WHERE siswa_id = $1', [userId]);
    if (!v) throw new HttpError(404, 'Siswa tidak ditemukan');
    const cfg = await db.getUjian();
    if (cfg.deteksiPelanggaran === false) return res.json({ success: true, blocked: false, count: 0, max: 0, disabled: true });
    if (v.paket_id === null) return res.json({ success: true, blocked: false, count: 0 });   // belum ada percobaan
    if (v.status === 'Diblokir') return res.json({ success: true, blocked: true, count: v.pelanggaran || 0 });
    if (v.status === 'Selesai') return res.json({ success: true, blocked: false, count: v.pelanggaran || 0 });

    const maxP = Number(cfg.maxPelanggaran) || 3;
    // Penambahan atomik: dua pelanggaran bersamaan tidak saling menimpa
    const { rows: [u] } = await db.query(
        `UPDATE nilai SET pelanggaran = pelanggaran + 1,
            log_pelanggaran = log_pelanggaran || to_jsonb($2::text),
            status = CASE WHEN pelanggaran + 1 >= $3 THEN 'Diblokir' ELSE status END,
            selesai_otomatis = selesai_otomatis OR (pelanggaran + 1 >= $3)
         WHERE siswa_id = $1 AND paket_id = $4 AND status = 'Belum' RETURNING pelanggaran, status`,
        [userId, new Date().toISOString(), maxP, v.paket_id]);
    if (!u) return res.json({ success: true, blocked: false, count: v.pelanggaran || 0 });
    if (u.status === 'Diblokir') {
        return res.json({ success: true, blocked: true, count: u.pelanggaran, pesan: cfg.pesanPelanggaran || 'Anda terdeteksi berpindah tab. Ujian dihentikan.' });
    }
    res.json({ success: true, blocked: false, count: u.pelanggaran, max: maxP });
}));

// ─── DATA SISWA (admin) ──────────────────────────────────────────────────────
const newSiswaId = () => Date.now().toString() + Math.random().toString(36).substr(2, 4);

app.post('/add-siswa', requireAdminAuth, h(async (req, res) => {
    const u = (req.body.username || '').toString().trim();
    if (!u) throw new HttpError(400, 'NIS wajib diisi!');
    await db.tx(async c => {
        const kelasId = await db.getOrCreateKelas(c, req.body.kelas);   // kosong → siswa tanpa kelas
        const r = await c.query(
            'INSERT INTO siswa (id, username, nama, kelas_id) VALUES ($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING',
            [newSiswaId(), u, (req.body.nama || '').toString(), kelasId]);
        if (!r.rowCount) throw new HttpError(400, 'NIS sudah ada!');   // rollback: kelas baru ikut dibatalkan
    });
    res.json({ success: true });
}));

app.post('/import-siswa', requireAdminAuth, h(async (req, res) => {
    const { siswaList } = req.body;
    if (!Array.isArray(siswaList)) throw new HttpError(400, 'Format tidak valid');
    let added = 0, skipped = 0;
    await db.tx(async c => {
        for (const s of siswaList) {
            const u = (s.username || '').toString().trim();
            const n = (s.nama || '').toString().trim();
            if (!u || !n) { skipped++; continue; }
            const ada = await c.query('SELECT 1 FROM siswa WHERE username = $1', [u]);
            if (ada.rowCount) { skipped++; continue; }   // NIS sudah ada: jangan buat kelas baru untuk baris yang dilewati
            const kelasId = await db.getOrCreateKelas(c, s.kelas);
            const r = await c.query('INSERT INTO siswa (id, username, nama, kelas_id) VALUES ($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING',
                [newSiswaId(), u, n, kelasId]);
            if (r.rowCount) added++; else skipped++;
        }
    });
    res.json({ success: true, added, skipped });
}));

// Reset = hapus percobaan (baris nilai; jawaban, autosave & urutan soal ikut terhapus lewat CASCADE).
// Riwayat nilai pada paket LAIN tidak tersentuh. {paketId} opsional; tanpa itu → percobaan saat ini.
app.post('/reset-siswa', requireAdminAuth, h(async (req, res) => {
    const id = String(req.body.id);
    await db.tx(async c => {
        const n = await db.resolveNilai(c, id, req.body.paketId, true);
        if (n) await c.query('DELETE FROM nilai WHERE siswa_id = $1 AND paket_id = $2', [id, n.paket_id]);
    });
    res.json({ success: true });
}));
// Reset semua: hapus percobaan pada paket yang SEDANG AKTIF di tiap kelas (riwayat paket lain tetap)
app.post('/reset-semua-siswa', requireAdminAuth, h(async (req, res) => {
    await db.query(
        `DELETE FROM nilai n USING siswa s JOIN ujian_aktif_paket ap ON ap.kelas_id = s.kelas_id
         WHERE n.siswa_id = s.id AND n.paket_id = ap.paket_id`);
    res.json({ success: true });
}));

app.delete('/delete-siswa/:id', requireAdminAuth, h(async (req, res) => {
    await db.query('DELETE FROM siswa WHERE id = $1', [req.params.id]);
    res.json({ success: true });
}));
app.delete('/delete-siswa-bulk', requireAdminAuth, h(async (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'ids array required');
    const r = await db.query('DELETE FROM siswa WHERE id = ANY($1::text[])', [ids.map(String)]);
    res.json({ success: true, deleted: r.rowCount });
}));

// Hapus paket: soal & konfigurasi aktif ikut terhapus (ON DELETE CASCADE); nilai siswa tetap
app.delete('/delete-bank/:id', requireAdminAuth, h(async (req, res) => {
    await db.query('DELETE FROM bank_soal WHERE id = $1', [Number(req.params.id) || 0]);
    res.json({ success: true });
}));

// Ubah satu soal (teks, pilihan, kunci). id & urutan soal tidak berubah, jadi jawaban siswa tetap terhubung.
// Nilai yang sudah tersimpan TIDAK dihitung ulang bila kunci diubah.
app.post('/update-soal', requireAdminAuth, h(async (req, res) => {
    const bankId = Number(req.body.bankId), soalId = Number(req.body.soalId);
    if (!Number.isSafeInteger(bankId) || !Number.isSafeInteger(soalId)) throw new HttpError(400, 'ID soal tidak valid');

    const konten = String(req.body.konten === undefined || req.body.konten === null ? '' : req.body.konten).trim();
    if (!konten) throw new HttpError(400, 'Teks soal tidak boleh kosong');
    if (konten.length > 2000000) throw new HttpError(400, 'Teks soal terlalu panjang');

    const kunciMentah = String(req.body.kunci === undefined || req.body.kunci === null ? '' : req.body.kunci).trim();
    if (!kunciMentah) throw new HttpError(400, 'Kunci jawaban wajib diisi (mis. B, A,C, 1-A,2-B, atau ESAI)');
    // normalizeKunci membuang huruf kecil, jadi ubah ke huruf besar dulu agar "b" dan "esai" diterima
    const kunci = normalizeKunci(kunciMentah.toUpperCase());
    const esai = kunci === 'ESAI';
    const menjodohkan = /^\d+-[A-E](,\d+-[A-E])+$/.test(kunci);
    if (!kunci || (!esai && !menjodohkan && !/^[A-E](,[A-E])*$/.test(kunci))) {
        throw new HttpError(400, 'Format kunci tidak valid. Contoh: B (PG), A,C (kompleks), 1-A,2-B (menjodohkan), ESAI');
    }

    let pilihan = [];
    if (!esai) {
        if (!Array.isArray(req.body.pilihan)) throw new HttpError(400, 'Pilihan jawaban tidak valid');
        pilihan = req.body.pilihan.map(p => String(p === undefined || p === null ? '' : p).trim());
        while (pilihan.length && !pilihan[pilihan.length - 1]) pilihan.pop();   // kosong di belakang dibuang
        if (pilihan.length < 2 || pilihan.length > 5) throw new HttpError(400, 'Pilihan jawaban harus 2 sampai 5 buah');
        if (pilihan.some(p => !p)) throw new HttpError(400, 'Pilihan tidak boleh kosong di tengah (isi berurutan dari A)');
        const huruf = menjodohkan ? kunci.split(',').map(k => k.split('-')[1]) : kunci.split(',');
        if (huruf.some(l => l.charCodeAt(0) - 65 >= pilihan.length)) throw new HttpError(400, 'Kunci menunjuk pilihan yang tidak ada');
    }
    const tipe = menjodohkan ? 'MENJODOHKAN' : (esai ? 'ESAI' : '');

    const r = await db.query(
        'UPDATE soal SET konten = $3, pilihan = $4::jsonb, kunci = $5, tipe = $6 WHERE id = $1 AND bank_id = $2',
        [soalId, bankId, konten, JSON.stringify(pilihan), kunci, tipe]);
    if (!r.rowCount) throw new HttpError(404, 'Soal tidak ditemukan');
    res.json({ success: true, soal: { id: soalId, konten, pilihan, kunci, tipe } });
}));

// ─── KELOLA MAPEL ────────────────────────────────────────────────────────────
app.get('/get-mapel', requireAdminAuth, h(async (req, res) => {
    const { rows } = await db.query(
        `SELECT m.id, m.nama, count(b.id)::int AS "jumlahPaket"
         FROM mapel m LEFT JOIN bank_soal b ON b.mapel_id = m.id
         GROUP BY m.id ORDER BY lower(m.nama), m.id`);
    res.json(rows);
}));

// Validasi nama mapel (dipakai tambah & ganti nama). Mengembalikan nama yang sudah dipangkas.
function cekNamaMapel(raw) {
    const nama = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!nama) throw new HttpError(400, 'Nama mapel tidak boleh kosong');
    if (nama.length > 100) throw new HttpError(400, 'Nama mapel maksimal 100 karakter');
    if (/[<>]/.test(nama)) throw new HttpError(400, 'Nama mapel tidak boleh mengandung karakter < atau >');
    return nama;
}

// Tambah mapel manual (tanpa harus import soal dulu).
app.post('/tambah-mapel', requireAdminAuth, h(async (req, res) => {
    const nama = cekNamaMapel(req.body.nama);
    const { rows: [row] } = await db.query(
        'INSERT INTO mapel (nama) VALUES ($1) ON CONFLICT ((lower(btrim(nama)))) DO NOTHING RETURNING id, nama', [nama]);
    if (!row) throw new HttpError(409, 'Mapel "' + nama + '" sudah ada.');
    res.json({ success: true, mapel: { id: row.id, nama: row.nama, jumlahPaket: 0 } });
}));

// Ganti nama mapel: semua paket yang memakainya otomatis ikut berubah (satu baris di tabel mapel).
app.post('/update-mapel', requireAdminAuth, h(async (req, res) => {
    const id = Number(req.body.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'ID mapel tidak valid');
    const nama = cekNamaMapel(req.body.nama);
    let row;
    try {
        ({ rows: [row] } = await db.query('UPDATE mapel SET nama = $2 WHERE id = $1 RETURNING id, nama', [id, nama]));
    } catch (e) {
        if (e.code === '23505') throw new HttpError(409, 'Mapel "' + nama + '" sudah ada. Gunakan nama lain.');
        throw e;
    }
    if (!row) throw new HttpError(404, 'Mapel tidak ditemukan');
    res.json({ success: true, mapel: row });
}));

// Hapus mapel: hanya bila tidak dipakai paket soal mana pun.
app.delete('/delete-mapel/:id', requireAdminAuth, h(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'ID mapel tidak valid');
    const { rows: [m] } = await db.query(
        'SELECT nama, (SELECT count(*) FROM bank_soal WHERE mapel_id = $1)::int AS n FROM mapel WHERE id = $1', [id]);
    if (!m) throw new HttpError(404, 'Mapel tidak ditemukan');
    const dipakai = jml => new HttpError(409, 'Mapel "' + m.nama + '" masih dipakai ' + (jml ? jml + ' ' : '') + 'paket soal. Hapus paket soalnya terlebih dahulu.');
    if (m.n > 0) throw dipakai(m.n);
    try { await db.query('DELETE FROM mapel WHERE id = $1', [id]); }
    catch (e) { if (e.code === '23503') throw dipakai(0); throw e; } // paket baru muncul tepat saat dihapus
    res.json({ success: true });
}));

// ─── IMPORT SOAL ─────────────────────────────────────────────────────────────
app.post('/import-soal', requireAdminAuth, upload.single('file_soal'), (req, res) => {
    const { kelas, mapel } = req.body;
    if (!req.file) return res.status(400).json({ success: false, message: 'File tidak ditemukan' });
    if (!mapel || !kelas) { rm(req.file.path); return res.status(400).json({ success: false, message: 'Mapel dan Kelas wajib diisi!' }); }
    if (/[<>]/.test(mapel) || /[<>]/.test(kelas)) { rm(req.file.path); return res.status(400).json({ success: false, message: 'Nama mapel dan kelas tidak boleh mengandung karakter < atau >' }); }
    mammoth.convertToHtml({ path: req.file.path }, {
        convertImage: mammoth.images.imgElement((image) => {
            return image.read().then((buf) => {
                const fn = Date.now() + '-' + Math.random().toString(36).substring(2, 8) + '.png';
                fs.writeFileSync(path.join(imagesDir, fn), buf);
                return { src: '/images/' + fn };
            });
        })
    }).then(async result => {
        const paragraphs = result.value.split(/<p[^>]*>/g);
        let daftarSoal = [], currentSoal = null, currentKonten = '';
        paragraphs.forEach(p => {
            let htmlPar = p.replace(/<\/p>/g, '').trim();
            let txt = htmlPar.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            const mS = txt.match(/^(\d+)[\.\)\-]/);
            const mO = txt.match(/^([A-Ea-e])[\.\)]/);
            if (mS) {
                if (currentSoal) { currentSoal.konten = currentKonten; currentSoal.kunci = normalizeKunci(currentSoal.kunci); daftarSoal.push(currentSoal); }
                currentSoal = { konten: '', pilihan: [], kunci: '' };
                currentKonten = htmlPar.replace(/^([\s<]*<[^>]*>[\s]*)*\d+\s*[\.\)\-]\s*/i, '').trim();
            } else if (currentSoal) {
                if (/^KUNCI\s*:/i.test(txt)) { currentSoal.kunci = txt.replace(/^KUNCI\s*[:\s]+/i, '').trim(); }
                else if (mO) { currentSoal.pilihan.push(txt.replace(/^([A-Ea-e])[\.\)]/, '').trim()); }
                else if (htmlPar !== '') { currentKonten += '<br>' + htmlPar; }
            }
        });
        if (currentSoal) { currentSoal.konten = currentKonten; currentSoal.kunci = normalizeKunci(currentSoal.kunci); daftarSoal.push(currentSoal); }
        let processed = [];
        for (let i = 0; i < daftarSoal.length; i++) {
            const soal = daftarSoal[i];
            const kunci = (soal.kunci || '').toUpperCase().trim();
            const isMatchKey = /^\d+-[A-E](,\d+-[A-E])+$/i.test(kunci);
            if (isMatchKey && processed.length > 0) {
                let subItems = [];
                while (processed.length > 0) { const last = processed[processed.length - 1]; if (last.kunci) break; if (last.pilihan && last.pilihan.length > 0) break; subItems.unshift(processed.pop()); }
                if (subItems.length > 0) {
                    const pilihanIdx = soal.konten.toLowerCase().indexOf('pilihan');
                    if (pilihanIdx !== -1) {
                        let optText = soal.konten.substring(pilihanIdx).replace(/^.*?pilihan\s*[:\s]*/i, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
                        const optParts = optText.split(/\s+(?=[A-E]\.)/);
                        soal.pilihan = [];
                        for (const part of optParts) { const cleaned = part.replace(/^[A-E]\.\s*/, '').trim(); if (cleaned) soal.pilihan.push(cleaned); }
                        soal.konten = soal.konten.substring(0, pilihanIdx).replace(/<br>\s*$/, '').replace(/<br>\s*$/, '').trim();
                    }
                    soal.konten = subItems.map(s => s.konten).join(' | ') + ' | ' + soal.konten;
                    soal.tipe = 'MENJODOHKAN';
                }
            }
            processed.push(soal);
        }
        daftarSoal = processed;
        if (!daftarSoal.length) { rm(req.file.path); return res.status(400).json({ success: false, message: 'Tidak ada soal terdeteksi.' }); }
        await db.tx(c => db.createBank(c, { mapel, kelas, daftarSoal }));
        rm(req.file.path);
        res.json({ success: true, total: daftarSoal.length });
    }).catch(err => { rm(req.file.path); console.error('import-soal:', err); res.status(500).json({ success: false, message: 'Gagal parsing Word: ' + err.message }); });
});

app.post('/import-soal-excel', requireAdminAuth, upload.single('file_excel'), h(async (req, res) => {
    const { kelas, mapel } = req.body;
    if (!req.file) throw new HttpError(400, 'File tidak ditemukan');
    try {
        if (!mapel || !kelas) throw new HttpError(400, 'Mapel dan Kelas wajib diisi!');
        if (/[<>]/.test(mapel) || /[<>]/.test(kelas)) throw new HttpError(400, 'Nama mapel dan kelas tidak boleh mengandung karakter < atau >');
        let rows;
        try {
            const wb = XLSX.readFile(req.file.path);
            rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
        } catch (e) { throw new HttpError(400, 'File Excel tidak dapat dibaca'); }
        if (!rows.length) throw new HttpError(400, 'File kosong');
        const daftarSoal = [];
        rows.forEach(row => {
            const tipe = (row.tipe || row.Tipe || '').toString().toUpperCase();
            const kunci = normalizeKunci(row.kunci || row.Kunci || '');
            const soalText = (row.soal || row.Soal || '').toString().trim();
            if (!soalText) return;
            const pilihan = [];
            if (tipe !== 'ESAI' && tipe !== 'ESAY' && kunci !== 'ESAI') {
                for (let i = 0; i <= 4; i++) {
                    const t = row['pilihan_' + String.fromCharCode(65 + i)] || row['Pilihan_' + String.fromCharCode(65 + i)] || '';
                    if (t.toString().trim()) pilihan.push(t.toString().trim());
                }
            }
            daftarSoal.push({ konten: soalText, pilihan, kunci, tipe });
        });
        if (!daftarSoal.length) throw new HttpError(400, 'Tidak ada soal valid');
        await db.tx(c => db.createBank(c, { mapel, kelas, daftarSoal }));
        res.json({ success: true, total: daftarSoal.length });
    } finally { rm(req.file.path); }
}));

// ─── BACKUP / RESTORE ────────────────────────────────────────────────────────
app.get('/backup', requireAdminAuth, h(async (req, res) => {
    const data = JSON.stringify(await db.exportState(), null, 2);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename=cbt_backup_' + new Date().toISOString().slice(0, 10) + '.json');
    res.send(data);
}));

app.post('/restore', requireAdminAuth, upload.single('file_backup'), h(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'File tidak ditemukan');
    try {
        let data;
        try { data = JSON.parse(fs.readFileSync(req.file.path, 'utf-8')); } catch (e) { throw new HttpError(400, 'Gagal restore: file bukan JSON valid'); }
        // Password admin & pengaturan tampilan yang sedang berjalan dipertahankan
        try { await db.importState(data, { keepAdmin: true, keepPengaturan: true }); }
        catch (e) { throw new HttpError(400, 'Gagal restore: ' + e.message); }
        res.json({ success: true, message: 'Data berhasil direstore!' });
    } finally { rm(req.file.path); }
}));

// ─── TEMPLATE ────────────────────────────────────────────────────────────────
app.get('/template/soal.xlsx', (req, res) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
        ['tipe', 'soal', 'pilihan_A', 'pilihan_B', 'pilihan_C', 'pilihan_D', 'pilihan_E', 'kunci'],
        ['PG', 'Ibu kota Indonesia adalah?', 'Jakarta', 'Surabaya', 'Bandung', 'Medan', 'Semarang', 'A'],
        ['KOMPLEKS', 'Pilih jawaban yang benar:', 'Pilihan A', 'Pilihan B', 'Pilihan C', '', '', 'A,B'],
        ['BENAR/SALAH', 'Indonesia merdeka tahun 1945', 'Benar', 'Salah', '', '', '', 'A'],
        ['MENJODOHKAN', 'Pasangkan: | Item1 | Item2', 'Jawaban1', 'Jawaban2', '', '', '', '1-A,2-B'],
        ['ESAI', 'Jelaskan pengertian gotong royong!', '', '', '', '', '', 'ESAI']
    ]), 'Template');
    res.setHeader('Content-Disposition', 'attachment; filename=template_soal.xlsx');
    res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

app.get('/template/siswa.xlsx', (req, res) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['NIS', 'Nama', 'Kelas'], ['1001', 'Ahmad Fauzi', '7A'], ['1002', 'Siti Aminah', '7B']]), 'Template');
    res.setHeader('Content-Disposition', 'attachment; filename=template_siswa.xlsx');
    res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

app.get('/template/soal.doc', h(async (req, res) => {
    const namaSekolah = esc(((await db.getPengaturan()).namaSekolah || 'SCHOOL NAME').toUpperCase());
    const docContent = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><style>body{font-family:'Times New Roman',serif;font-size:12pt;margin:2.5cm 3cm;line-height:1.6}h1{text-align:center;font-size:14pt;margin-bottom:2pt}h2{text-align:center;font-size:12pt;font-weight:normal;margin-top:0;margin-bottom:18pt}.hr{border:none;border-top:2px solid #000;margin:10px 0 20px}.soal{margin-bottom:16pt}.opsi{margin-left:30pt;margin-top:2pt}.kunci{font-weight:bold;margin-top:4pt}.petunjuk{margin-top:30pt;padding:12px 16px;border:1pt solid #999;background:#f9f9f9;font-size:11pt;line-height:1.5}</style></head><body><h1>${namaSekolah}</h1><h2>UJIAN AKHIR SEMESTER</h2><div style="text-align:center;margin-bottom:16pt"><b>Mata Pelajaran : ..........................</b><br><b>Kelas : ..........................</b></div><div class="hr"></div><div class="soal"><p><b>1.</b> Ibu kota negara Indonesia adalah ...</p><p class="opsi">A. Surabaya</p><p class="opsi">B. Jakarta</p><p class="opsi">C. Bandung</p><p class="opsi">D. Medan</p><p class="opsi">E. Semarang</p><p class="kunci">Kunci: B</p></div><div class="soal"><p><b>2.</b> Berikut sumber energi terbarukan ...<br>(Pilih lebih dari satu)</p><p class="opsi">A. Sinar matahari</p><p class="opsi">B. Batu bara</p><p class="opsi">C. Angin</p><p class="opsi">D. Bahan bakar minyak</p><p class="kunci">Kunci: A,C</p></div><div class="soal"><p><b>3.</b> Indonesia merdeka pada tanggal 17 Agustus 1945</p><p class="opsi">A. Benar</p><p class="opsi">B. Salah</p><p class="kunci">Kunci: A</p></div><div class="soal"><p><b>4.</b> Pasangkan pernyataan berikut!</p><p class="opsi">1. Lambang negara</p><p class="opsi">2. Lagu kebangsaan</p><p class="opsi">3. Hari kemerdekaan</p><p style="margin-left:30pt;margin-top:8pt"><b>Pilihan:</b>&nbsp;&nbsp;A. Indonesia Raya&nbsp;&nbsp;&nbsp;B. 17 Agustus&nbsp;&nbsp;&nbsp;C. Garuda Pancasila</p><p class="kunci">Kunci: 1-C,2-A,3-B</p></div><div class="soal"><p><b>5.</b> Jelaskan pengertian gotong royong!</p><p>...................................................................................................................................................</p><p class="kunci">Kunci: ESAI</p></div><div class="petunjuk"><b>PETUNJUK:</b><br>1. Soal diawali nomor urut diikuti titik<br>2. Pilihan diawali huruf kapital diikuti titik (A. B. C. D. E.)<br>3. Kunci: <b>Kunci: huruf jawaban</b><br>4. Kompleks: kunci dipisah koma (Kunci: A,C)<br>5. Benar/Salah: A=Benar, B=Salah<br>6. Menjodohkan: Kunci: 1-A,2-B,3-C<br>7. Esai: Kunci: ESAI</div></body></html>`;
    res.setHeader('Content-Type', 'application/msword');
    res.setHeader('Content-Disposition', 'attachment; filename=template_soal.doc');
    res.send(docContent);
}));

// ─── ANALISIS SOAL ───────────────────────────────────────────────────────────
app.get('/analisis-soal/:paketId', requireAdminAuth, h(async (req, res) => {
    const paketId = Number(req.params.paketId);
    const bank = await db.getBank(paketId);
    if (!bank) return res.json({ success: false, message: 'Paket tidak ditemukan' });
    const { rows: [{ n: totalSiswa }] } = await db.query("SELECT count(*)::int AS n FROM nilai WHERE paket_id = $1 AND status = 'Selesai'", [paketId]);
    const { rows: jawab } = await db.query(
        `SELECT j.nomor, j.jawaban FROM jawaban j JOIN nilai n ON n.siswa_id = j.siswa_id AND n.paket_id = j.paket_id
         WHERE n.paket_id = $1 AND n.status = 'Selesai'`, [paketId]);
    const perNomor = new Map();
    jawab.forEach(j => { if (!perNomor.has(j.nomor)) perNomor.set(j.nomor, []); perNomor.get(j.nomor).push(j.jawaban); });
    const data = bank.daftarSoal.map((soal, idx) => {
        let benar = 0;
        (perNomor.get(idx) || []).forEach(jawaban => {
            const g = gradeAnswer(soal, jawaban);
            if (!g.esai && g.benar) benar++;
        });
        return { nomor: idx + 1, konten: soal.konten.substring(0, 60), benar, totalSiswa, persen: totalSiswa ? Math.round((benar / totalSiswa) * 100) : 0 };
    });
    res.json({ success: true, data });
}));

// ─── UPLOAD LOGO ─────────────────────────────────────────────────────────────
const uploadLogo = multer({ dest: 'uploads/', limits: { fileSize: 2 * 1024 * 1024 } });
app.post('/upload-logo', requireAdminAuth, uploadLogo.single('logo'), (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Tidak ada file' });
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(req.file.mimetype)) {
        rm(req.file.path);
        return res.status(400).json({ success: false, message: 'File harus berupa gambar (PNG/JPG/GIF/WEBP)' });
    }
    try {
        fs.copyFileSync(req.file.path, path.join(__dirname, 'public', 'logo_sekolah.png'));
        rm(req.file.path);
        res.json({ success: true, path: '/logo_sekolah.png' });
    } catch (e) {
        rm(req.file.path);
        res.status(500).json({ success: false, message: 'Gagal menyimpan logo: ' + e.message });
    }
});

app.use((err, req, res, next) => {
    console.error('Server Error:', err);
    res.status(err.status || 500).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran file terlalu besar' : 'Terjadi kesalahan server' });
});

// ─── START ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
const server = http.createServer(app);

(async () => {
    if (!process.env.DATABASE_URL) {
        console.error('DATABASE_URL belum diatur. Salin .env.example menjadi .env lalu isi koneksi PostgreSQL.');
        process.exit(1);
    }
    try {
        await db.migrate();
    } catch (e) {
        console.error(db.pesanKoneksi(e) || ('Tidak dapat terhubung / menyiapkan PostgreSQL: ' + e.message));
        process.exit(1);
    }
    try {
        const { rows: [c] } = await db.query('SELECT (SELECT count(*) FROM siswa) + (SELECT count(*) FROM bank_soal) AS n');
        if (Number(c.n) === 0 && fs.existsSync(path.join(__dirname, 'db.json'))) {
            console.log('PERHATIAN: database masih kosong tetapi db.json ditemukan. Jalankan "npm run import-json" untuk memindahkan data lama.');
        }
    } catch (e) {}
    server.listen(PORT, () => console.log('CBT Server berjalan di port ' + PORT + ' (PostgreSQL terhubung)'));
})();

function shutdown() { server.close(() => db.close().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
