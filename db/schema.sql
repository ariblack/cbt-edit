-- CBT Online — skema PostgreSQL
-- Dijalankan otomatis saat server start (idempotent: aman dijalankan berulang).

CREATE TABLE IF NOT EXISTS admin_auth (
    id        smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    password  text    NOT NULL DEFAULT '',
    is_set    boolean NOT NULL DEFAULT false
);

-- Sesi login admin (token disimpan dalam bentuk hash SHA-256)
CREATE TABLE IF NOT EXISTS admin_session (
    token_hash text PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS ujian_config (
    id                  smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    durasi              integer NOT NULL DEFAULT 60,
    tampilkan_nilai     boolean NOT NULL DEFAULT true,
    max_pelanggaran     integer NOT NULL DEFAULT 3,
    pesan_pelanggaran   text    NOT NULL DEFAULT 'Anda terdeteksi berpindah tab atau aplikasi. Ujian Anda dihentikan. Serahkan perangkat Anda kepada pengawas ujian.',
    deteksi_pelanggaran boolean NOT NULL DEFAULT true,
    alarm_type          text    NOT NULL DEFAULT 'beep',
    alarm_durasi        integer NOT NULL DEFAULT 3000,
    acak_soal           boolean NOT NULL DEFAULT false,
    durasi_per_paket    boolean NOT NULL DEFAULT false,
    durasi_per_soal     integer NOT NULL DEFAULT 0      -- detik per soal; 0 = nonaktif (siswa bebas berpindah soal)
);
-- Database lama: tambahkan kolom bila belum ada
ALTER TABLE ujian_config ADD COLUMN IF NOT EXISTS durasi_per_soal integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS pengaturan (
    id              smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    nama_sekolah    text    NOT NULL DEFAULT 'SMP MUHAMMADIYAH 14',
    nama_aplikasi   text    NOT NULL DEFAULT 'CBT Online',
    ukuran_sekolah  integer NOT NULL DEFAULT 18,
    ukuran_aplikasi integer NOT NULL DEFAULT 13,
    tema            text    NOT NULL DEFAULT 'green',
    tema_login      text    NOT NULL DEFAULT 'green',
    layout_login    text    NOT NULL DEFAULT 'modern'
);

-- Daftar mata pelajaran (master). Nama unik tanpa membedakan huruf besar/kecil & spasi pinggir.
CREATE TABLE IF NOT EXISTS mapel (
    id         serial PRIMARY KEY,
    nama       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_mapel_nama ON mapel ((lower(btrim(nama))));

-- Daftar kelas (master). Nama unik tanpa membedakan huruf besar/kecil & spasi pinggir.
CREATE TABLE IF NOT EXISTS kelas (
    id         serial PRIMARY KEY,
    nama       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kelas_nama ON kelas ((lower(btrim(nama))));

CREATE TABLE IF NOT EXISTS bank_soal (
    id         bigint PRIMARY KEY,          -- timestamp ms (kompatibel dengan data lama)
    -- mapel tidak bisa dihapus selama masih dipakai paket soal (RESTRICT)
    mapel_id   integer NOT NULL REFERENCES mapel(id) ON DELETE RESTRICT,
    -- kelas tidak bisa dihapus selama masih dipakai (RESTRICT)
    kelas_id   integer NOT NULL REFERENCES kelas(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS soal (
    id      bigserial PRIMARY KEY,
    bank_id bigint  NOT NULL REFERENCES bank_soal(id) ON DELETE CASCADE,
    urut    integer NOT NULL,               -- urutan asli di paket soal (0-based)
    konten  text    NOT NULL DEFAULT '',
    pilihan jsonb   NOT NULL DEFAULT '[]',
    kunci   text    NOT NULL DEFAULT '',
    tipe    text    NOT NULL DEFAULT '',
    UNIQUE (bank_id, urut)
);

-- Paket yang sedang aktif per kelas (satu paket aktif per kelas)
CREATE TABLE IF NOT EXISTS ujian_aktif_paket (
    id         serial PRIMARY KEY,
    paket_id   bigint  NOT NULL REFERENCES bank_soal(id) ON DELETE CASCADE,
    kelas_id   integer NOT NULL UNIQUE REFERENCES kelas(id) ON DELETE RESTRICT,
    bobot_pg   integer NOT NULL DEFAULT 60,
    bobot_esai integer NOT NULL DEFAULT 40,
    durasi     integer
);

CREATE TABLE IF NOT EXISTS siswa (
    id         text PRIMARY KEY,
    username   text NOT NULL UNIQUE,  -- NIS
    nama       text NOT NULL DEFAULT '',
    kelas_id   integer REFERENCES kelas(id) ON DELETE RESTRICT,   -- NULL = tanpa kelas
    created_at timestamptz NOT NULL DEFAULT now()
);

-- NILAI: satu baris per siswa per paket soal yang diikuti.
-- Seorang siswa bisa punya banyak baris (satu untuk tiap paket), sehingga nilai paket lama
-- tidak hilang ketika kelas berpindah ke paket ujian berikutnya.
-- Baris dibuat saat siswa login ke paket tersebut (atau saat admin memblokirnya).
--   status    : Belum (belum/ sedang mengerjakan) | Selesai | Diblokir  — berlaku untuk paket ini saja
--   bobot_*   : bobot PG/esai yang berlaku saat hasil dikirim (koreksi esai di kemudian hari tetap
--               memakai bobot yang sama walau paketnya sudah tidak aktif)
CREATE TABLE IF NOT EXISTS nilai (
    siswa_id         text   NOT NULL REFERENCES siswa(id) ON DELETE CASCADE,
    -- paket_id sengaja TANPA foreign key: riwayat nilai tetap tersimpan walau paket soal dihapus
    paket_id         bigint NOT NULL,
    status           text   NOT NULL DEFAULT 'Belum',
    nilai_otomatis   double precision NOT NULL DEFAULT 0,   -- nilai PG (0-100)
    nilai_esai       double precision NOT NULL DEFAULT 0,
    total_nilai      double precision NOT NULL DEFAULT 0,
    na               double precision NOT NULL DEFAULT 0,   -- nilai akhir terbobot
    bobot_pg         integer,
    bobot_esai       integer,
    pelanggaran      integer NOT NULL DEFAULT 0,
    log_pelanggaran  jsonb   NOT NULL DEFAULT '[]',
    selesai_otomatis boolean NOT NULL DEFAULT false,
    ujian_mulai      bigint,                                -- epoch ms
    selesai_pada     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (siswa_id, paket_id)
);

-- Jawaban final peserta: SATU BARIS PER SOAL YANG DIJAWAB, per siswa per paket (mengacu ke nilai).
-- nomor = urutan ASLI soal di paket (0-based), bukan urutan acak yang dilihat siswa.
-- jawaban (jsonb): string untuk PG/kompleks/esai ("B", "A,C", "teks esai"),
--                  objek untuk menjodohkan ({"1":"A","2":"C"}).
-- Soal yang tidak dijawab tidak punya baris.
CREATE TABLE IF NOT EXISTS jawaban (
    siswa_id   text    NOT NULL,
    paket_id   bigint  NOT NULL,
    nomor      integer NOT NULL CHECK (nomor >= 0),
    -- soal_id: butir soal terkait; jadi NULL bila paket dihapus (jawaban & nilai tetap tersimpan)
    soal_id    bigint REFERENCES soal(id) ON DELETE SET NULL,
    jawaban    jsonb  NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (siswa_id, paket_id, nomor),
    FOREIGN KEY (siswa_id, paket_id) REFERENCES nilai(siswa_id, paket_id) ON DELETE CASCADE
);

-- Cadangan jawaban selama ujian berjalan (satu baris per siswa per paket, ditimpa tiap autosave).
-- Kunci objek = urutan soal yang dilihat siswa (bisa acak).
CREATE TABLE IF NOT EXISTS jawaban_autosave (
    siswa_id   text   NOT NULL,
    paket_id   bigint NOT NULL,
    data       jsonb  NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (siswa_id, paket_id),
    FOREIGN KEY (siswa_id, paket_id) REFERENCES nilai(siswa_id, paket_id) ON DELETE CASCADE
);

-- Urutan soal yang diterima tiap siswa pada tiap paket (diacak bila fitur "acak soal" aktif, jika tidak = urutan asli).
-- Dibuat sekali saat login pertama ke paket itu dan dipakai ulang bila siswa login lagi.
-- posisi = nomor urut yang DILIHAT siswa (0-based); soal_id = butir soal yang tampil di posisi itu.
-- Dipakai untuk memetakan jawaban siswa kembali ke nomor asli soal saat hasil dikirim.
CREATE TABLE IF NOT EXISTS acak_soal (
    siswa_id text    NOT NULL,
    paket_id bigint  NOT NULL,
    posisi   integer NOT NULL CHECK (posisi >= 0),
    soal_id  bigint  NOT NULL REFERENCES soal(id) ON DELETE CASCADE,
    PRIMARY KEY (siswa_id, paket_id, posisi),
    UNIQUE (siswa_id, paket_id, soal_id),
    FOREIGN KEY (siswa_id, paket_id) REFERENCES nilai(siswa_id, paket_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_acak_soal_soal ON acak_soal (soal_id);
CREATE INDEX IF NOT EXISTS idx_jawaban_soal  ON jawaban (soal_id);
CREATE INDEX IF NOT EXISTS idx_nilai_status  ON nilai (status);
CREATE INDEX IF NOT EXISTS idx_nilai_paket   ON nilai (paket_id);
CREATE INDEX IF NOT EXISTS idx_soal_bank     ON soal (bank_id, urut);
CREATE INDEX IF NOT EXISTS idx_session_exp   ON admin_session (expires_at);
