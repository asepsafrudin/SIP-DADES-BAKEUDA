-- Skema PostgreSQL Lokal SIP-DADES-BAKEUDA (pengganti Appwrite Cloud)
-- Database: sipdades_db (port 5433)

CREATE TABLE IF NOT EXISTS master_desa (
  "$id" TEXT PRIMARY KEY,
  kode_desa TEXT,
  nama_desa TEXT NOT NULL,
  kecamatan TEXT NOT NULL,
  no_rekening TEXT,
  nama_kepala_desa TEXT,
  pagu_pbb_p2 DOUBLE PRECISION DEFAULT 0,
  status_pbb_lunas BOOLEAN DEFAULT TRUE,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_master_desa_nama ON master_desa (nama_desa);
CREATE INDEX IF NOT EXISTS idx_master_desa_kecamatan ON master_desa (kecamatan);

CREATE TABLE IF NOT EXISTS master_sumber_dana (
  "$id" TEXT PRIMARY KEY,
  kode_sumber TEXT NOT NULL,
  nama_sumber TEXT NOT NULL,
  dasar_hukum TEXT,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pagu_alokasi (
  "$id" TEXT PRIMARY KEY,
  desa TEXT REFERENCES master_desa("$id") ON DELETE CASCADE,
  desa_id TEXT,
  sumber_dana TEXT REFERENCES master_sumber_dana("$id"),
  jenis_dana TEXT,
  tahun_anggaran INTEGER NOT NULL,
  nama_kegiatan TEXT,
  total_pagu_bruto DOUBLE PRECISION DEFAULT 0,
  pagu_total DOUBLE PRECISION DEFAULT 0,
  realisasi_kumulatif DOUBLE PRECISION DEFAULT 0,
  sisa_pagu DOUBLE PRECISION DEFAULT 0,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pagu_desa_tahun ON pagu_alokasi (desa, tahun_anggaran);
CREATE INDEX IF NOT EXISTS idx_pagu_sumber ON pagu_alokasi (sumber_dana);

CREATE TABLE IF NOT EXISTS transaksi_pencairan (
  "$id" TEXT PRIMARY KEY,
  desa_id TEXT,
  pagu TEXT,
  pagu_id TEXT,
  jenis_dana TEXT DEFAULT 'ADD',
  bulan_penyaluran TEXT,
  tahap_ke TEXT,
  nominal_pengajuan DOUBLE PRECISION DEFAULT 0,
  potongan_bpjs DOUBLE PRECISION DEFAULT 0,
  nominal_net DOUBLE PRECISION DEFAULT 0,
  nominal_pencairan_net DOUBLE PRECISION DEFAULT 0,
  keterangan TEXT,
  no_rekomendasi TEXT,
  status TEXT DEFAULT 'DRAFT',
  status_verifikasi TEXT DEFAULT 'DRAFT',
  file_kuitansi_id TEXT,
  hasil_ocr TEXT,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trx_desa_jenis ON transaksi_pencairan (desa_id, jenis_dana);
CREATE INDEX IF NOT EXISTS idx_trx_status ON transaksi_pencairan (status_verifikasi);

CREATE TABLE IF NOT EXISTS kwitansi_cetak (
  "$id" TEXT PRIMARY KEY,
  transaksi_id TEXT,
  desa_id TEXT,
  nomor_kuitansi TEXT,
  nominal_bruto DOUBLE PRECISION DEFAULT 0,
  potongan_bpjs DOUBLE PRECISION DEFAULT 0,
  nominal_net DOUBLE PRECISION DEFAULT 0,
  terbilang TEXT,
  printed_at TIMESTAMPTZ DEFAULT NOW(),
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS potongan_bpjs_bulanan (
  "$id" TEXT PRIMARY KEY,
  desa_id TEXT,
  bulan_tagihan TEXT,
  tahun_anggaran INTEGER DEFAULT 2026,
  total_iuran_4_persen DOUBLE PRECISION DEFAULT 0,
  total_iuran_1_persen DOUBLE PRECISION DEFAULT 0,
  total_potongan DOUBLE PRECISION DEFAULT 0,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS master_regulasi (
  "$id" TEXT PRIMARY KEY,
  tahun_anggaran INTEGER NOT NULL,
  nama_peraturan TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  is_active BOOLEAN DEFAULT FALSE,
  status_persetujuan TEXT DEFAULT 'PENDING',
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_master_regulasi_tahun_active ON master_regulasi (tahun_anggaran, is_active);

CREATE TABLE IF NOT EXISTS staging_master_regulasi (
  "$id" TEXT PRIMARY KEY,
  tahun_anggaran INTEGER NOT NULL,
  nama_peraturan TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  is_active BOOLEAN DEFAULT FALSE,
  status_persetujuan TEXT DEFAULT 'PENDING',
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_log_regulasi (
  "$id" TEXT PRIMARY KEY,
  regulasi_id TEXT NOT NULL,
  tahun_anggaran INTEGER NOT NULL,
  approver_email TEXT NOT NULL,
  action TEXT NOT NULL,
  notes TEXT,
  timestamp TEXT NOT NULL,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rate_limit (
  "$id" TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  timestamp BIGINT NOT NULL,
  ip TEXT,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_id_ts ON rate_limit (identifier, timestamp);

CREATE TABLE IF NOT EXISTS admin_settings (
  "$id" TEXT PRIMARY KEY,
  setting_key TEXT UNIQUE,
  setting_value TEXT,
  active BOOLEAN DEFAULT FALSE,
  "updatedAt" TEXT,
  "monthlyUsageCostUsd" DOUBLE PRECISION DEFAULT 0,
  "monthlyBudgetLimitUsd" DOUBLE PRECISION DEFAULT 6.25,
  updated_by TEXT,
  reason TEXT,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  "$id" TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('ADMIN', 'USER')),
  is_active BOOLEAN DEFAULT TRUE,
  "$createdAt" TIMESTAMPTZ DEFAULT NOW(),
  "$updatedAt" TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
