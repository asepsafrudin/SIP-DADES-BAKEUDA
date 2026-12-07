import { NextRequest, NextResponse } from 'next/server';
import { databases, pgPool, Query, ID } from '@/lib/pgDb';
import { verifyAuth } from '@/lib/authMiddleware';
import { logger } from '@/utils/logger';

const DB_ID = 'sipdades_db';
const REGULASI_COL = 'master_regulasi';
const STAGING_COL = 'staging_master_regulasi';
const AUDIT_LOG_COL = 'audit_log_regulasi';

export async function GET(request: NextRequest) {
  const auth = await verifyAuth(request, ['ADMIN']);
  if (!auth.authorized) return auth.response!;

  try {
    const [stagingList, prodList] = await Promise.all([
      databases.listDocuments(DB_ID, STAGING_COL, [Query.orderDesc('tahun_anggaran'), Query.limit(100)]),
      databases.listDocuments(DB_ID, REGULASI_COL, [Query.orderDesc('tahun_anggaran'), Query.limit(100)]),
    ]);

    const combined = [
      ...stagingList.documents
        .filter((d) => d.status_persetujuan !== 'APPROVED')
        .map((d) => ({ ...d, source_table: STAGING_COL })),
      ...prodList.documents.map((d) => ({ ...d, source_table: REGULASI_COL })),
    ];

    return NextResponse.json({
      status: 'success',
      total: combined.length,
      data: combined,
    });
  } catch (err: unknown) {
    logger.error('REGULASI_APPROVAL_GET', 'Failed to retrieve regulations list', err);
    const message = err instanceof Error ? err.message : 'Failed to list regulations.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await verifyAuth(request, ['ADMIN']);
  if (!auth.authorized) return auth.response!;

  const client = await pgPool.connect();
  let inTx = false;

  try {
    const body = (await request.json()) as { regulasi_id?: string; action?: string; notes?: string };
    const { regulasi_id, action, notes } = body;

    if (!regulasi_id || !action) {
      return NextResponse.json({ error: 'regulasi_id dan action wajib dikirim.' }, { status: 400 });
    }

    if (action !== 'APPROVE' && action !== 'REJECT') {
      return NextResponse.json({ error: 'Action harus bernilai APPROVE atau REJECT.' }, { status: 400 });
    }

    // Cek apakah draf berasal dari staging_master_regulasi atau sudah ada di master_regulasi
    let sourceTable = STAGING_COL;
    let doc = await databases.getDocument(DB_ID, STAGING_COL, regulasi_id).catch(() => null);
    if (!doc) {
      sourceTable = REGULASI_COL;
      doc = await databases.getDocument(DB_ID, REGULASI_COL, regulasi_id);
    }

    const targetTahun = Number(doc.tahun_anggaran);
    const email = auth.context?.email || 'admin@sipdades.go.id';

    await client.query('BEGIN');
    inTx = true;

    if (action === 'APPROVE') {
      // 1. Nonaktifkan regulasi aktif lain untuk tahun_anggaran yang sama di produksi
      await client.query(
        'UPDATE master_regulasi SET is_active = FALSE, "$updatedAt" = NOW() WHERE tahun_anggaran = $1 AND is_active = TRUE AND "$id" <> $2',
        [targetTahun, regulasi_id]
      );

      let promotedId = regulasi_id;
      if (sourceTable === STAGING_COL) {
        // Promosikan dari staging_master_regulasi ke master_regulasi
        promotedId = ID.unique();
        await client.query(
          `INSERT INTO master_regulasi ("$id", tahun_anggaran, nama_peraturan, rules_json, is_active, status_persetujuan)
           VALUES ($1, $2, $3, $4, TRUE, 'APPROVED')`,
          [promotedId, targetTahun, doc.nama_peraturan, doc.rules_json]
        );
        await client.query(
          `UPDATE staging_master_regulasi
           SET status_persetujuan = 'APPROVED', is_active = FALSE, "$updatedAt" = NOW()
           WHERE "$id" = $1`,
          [regulasi_id]
        );
      } else {
        await client.query(
          `UPDATE master_regulasi
           SET is_active = TRUE, status_persetujuan = 'APPROVED', "$updatedAt" = NOW()
           WHERE "$id" = $1`,
          [regulasi_id]
        );
      }

      await client.query(
        `INSERT INTO ${AUDIT_LOG_COL} ("$id", regulasi_id, tahun_anggaran, approver_email, action, notes, timestamp)
         VALUES ($1, $2, $3, $4, 'APPROVE', $5, $6)`,
        [
          ID.unique(),
          promotedId,
          targetTahun,
          email,
          notes || 'Disetujui dan dipromosikan dari staging ke production.',
          new Date().toISOString(),
        ]
      );

      await client.query('COMMIT');
      inTx = false;

      logger.info('REGULASI_APPROVAL_POST', `Regulation ${promotedId} approved by ${email}`);
      return NextResponse.json({
        status: 'success',
        message: `Regulasi ${doc.nama_peraturan || doc.$id} berhasil disetujui dan diaktifkan untuk TA ${targetTahun}.`,
      });
    } else {
      // REJECT
      await client.query(
        `UPDATE ${sourceTable}
         SET is_active = FALSE, status_persetujuan = 'REJECTED', "$updatedAt" = NOW()
         WHERE "$id" = $1`,
        [regulasi_id]
      );

      await client.query(
        `INSERT INTO ${AUDIT_LOG_COL} ("$id", regulasi_id, tahun_anggaran, approver_email, action, notes, timestamp)
         VALUES ($1, $2, $3, $4, 'REJECT', $5, $6)`,
        [
          ID.unique(),
          regulasi_id,
          targetTahun,
          email,
          notes || 'Draf ditolak oleh verifikator.',
          new Date().toISOString(),
        ]
      );

      await client.query('COMMIT');
      inTx = false;

      logger.info('REGULASI_APPROVAL_POST', `Regulation ${regulasi_id} rejected by ${email}`);
      return NextResponse.json({
        status: 'success',
        message: `Regulasi draf ${doc.nama_peraturan || doc.$id} berhasil ditolak.`,
      });
    }
  } catch (err: unknown) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    logger.error('REGULASI_APPROVAL_POST', 'Approval process failed', err);
    const message = err instanceof Error ? err.message : 'Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    client.release();
  }
}
