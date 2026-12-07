#!/usr/bin/env python3
"""
Seed database PostgreSQL lokal `sipdades_db` dari snapshot Appwrite JSON
dan inisialisasi regulasi default TA 2026 serta pengaturan kill-switch.
"""

import json
import subprocess
from pathlib import Path

SNAPSHOT_PATH = Path(__file__).resolve().parent.parent / "storage/backups/sipdades_db_snapshot_2026-08-05T01-20-53-582Z.json"


def sql_val(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v).replace("'", "''")
    return f"'{s}'"


def main():
    data = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))
    cols = data.get("collections", {})

    stmts = ["BEGIN;"]

    # 1. master_sumber_dana
    for doc in cols.get("master_sumber_dana", []):
        stmts.append(
            f'INSERT INTO master_sumber_dana ("$id", kode_sumber, nama_sumber, dasar_hukum, "$createdAt", "$updatedAt") '
            f'VALUES ({sql_val(doc["$id"])}, {sql_val(doc.get("kode_sumber"))}, {sql_val(doc.get("nama_sumber"))}, '
            f'{sql_val(doc.get("dasar_hukum"))}, {sql_val(doc.get("$createdAt"))}, {sql_val(doc.get("$updatedAt"))}) '
            f'ON CONFLICT ("$id") DO NOTHING;'
        )

    # 2. master_desa
    for doc in cols.get("master_desa", []):
        stmts.append(
            f'INSERT INTO master_desa ("$id", kode_desa, nama_desa, kecamatan, no_rekening, nama_kepala_desa, "$createdAt", "$updatedAt") '
            f'VALUES ({sql_val(doc["$id"])}, {sql_val(doc.get("kode_desa"))}, {sql_val(doc.get("nama_desa"))}, '
            f'{sql_val(doc.get("kecamatan"))}, {sql_val(doc.get("no_rekening"))}, {sql_val(doc.get("nama_kepala_desa"))}, '
            f'{sql_val(doc.get("$createdAt"))}, {sql_val(doc.get("$updatedAt"))}) '
            f'ON CONFLICT ("$id") DO NOTHING;'
        )

    # 3. pagu_alokasi
    for doc in cols.get("pagu_alokasi", []):
        total_bruto = doc.get("total_pagu_bruto") or 0
        pagu_total = doc.get("pagu_total") or total_bruto
        stmts.append(
            f'INSERT INTO pagu_alokasi ("$id", desa, desa_id, sumber_dana, jenis_dana, tahun_anggaran, nama_kegiatan, total_pagu_bruto, pagu_total, sisa_pagu, "$createdAt", "$updatedAt") '
            f'VALUES ({sql_val(doc["$id"])}, {sql_val(doc.get("desa"))}, {sql_val(doc.get("desa_id") or doc.get("desa"))}, '
            f'{sql_val(doc.get("sumber_dana"))}, {sql_val(doc.get("jenis_dana"))}, {sql_val(doc.get("tahun_anggaran", 2026))}, '
            f'{sql_val(doc.get("nama_kegiatan"))}, {sql_val(total_bruto)}, {sql_val(pagu_total)}, {sql_val(pagu_total)}, '
            f'{sql_val(doc.get("$createdAt"))}, {sql_val(doc.get("$updatedAt"))}) '
            f'ON CONFLICT ("$id") DO NOTHING;'
        )

    # 4. Default master_regulasi TA 2026
    default_rules = json.dumps({
        "tahun_anggaran": 2026,
        "perbup_add": {"addm_pct": 0.70, "addp_pct": 0.30, "limit_bulanan": 0.08333},
        "perbup_bhpr": {"min_alokasi_pajak_pct": 0.20, "max_reward_petugas_pct": 0.10},
        "bpjs": {"iuran_pemda_pct": 0.04, "iuran_pribadi_pct": 0.01, "bulan_potongan": "Januari"}
    })
    stmts.append(
        f'INSERT INTO master_regulasi ("$id", tahun_anggaran, nama_peraturan, rules_json, is_active, status_persetujuan) '
        f"VALUES ('regulasi_2026_default', 2026, 'Perbup ADD No. 1/2026 & Perbup BHPR No. 5/2026', {sql_val(default_rules)}, TRUE, 'APPROVED') "
        f'ON CONFLICT ("$id") DO NOTHING;'
    )

    # 5. Default admin_settings (kill_switch_state)
    stmts.append(
        f'INSERT INTO admin_settings ("$id", setting_key, setting_value, active, "updatedAt", "monthlyUsageCostUsd", "monthlyBudgetLimitUsd", updated_by, reason) '
        f"VALUES ('kill_switch_state', 'ai_ocr_kill_switch', 'false', FALSE, NOW()::text, 0, 6.25, 'system-seed', 'Operational Normal') "
        f'ON CONFLICT ("$id") DO NOTHING;'
    )

    stmts.append("COMMIT;")
    sql_payload = "\n".join(stmts)

    proc = subprocess.run(
        ["psql", "-p", "5433", "-d", "sipdades_db", "-v", "ON_ERROR_STOP=1", "-q"],
        input=sql_payload,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        print("SEED ERROR:", proc.stderr)
        raise SystemExit(proc.returncode)

    # Verify counts
    verify = subprocess.run(
        [
            "psql", "-p", "5433", "-d", "sipdades_db", "-t", "-A", "-c",
            "SELECT 'master_desa=' || COUNT(*) FROM master_desa "
            "UNION ALL SELECT 'master_sumber_dana=' || COUNT(*) FROM master_sumber_dana "
            "UNION ALL SELECT 'pagu_alokasi=' || COUNT(*) FROM pagu_alokasi "
            "UNION ALL SELECT 'master_regulasi=' || COUNT(*) FROM master_regulasi "
            "UNION ALL SELECT 'admin_settings=' || COUNT(*) FROM admin_settings;"
        ],
        text=True,
        capture_output=True,
    )
    print(verify.stdout.strip())


if __name__ == "__main__":
    main()
