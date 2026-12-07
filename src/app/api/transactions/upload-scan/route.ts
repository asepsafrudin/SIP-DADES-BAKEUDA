import { NextRequest, NextResponse } from 'next/server';
import { pgPool } from '@/lib/pgDb';
import { verifyAuth } from '@/lib/authMiddleware';
import { uploadScanDocument } from '@/lib/storageClient';
import { logger } from '@/utils/logger';

const SUMBER_DANA_MAP: Record<string, string> = {
  ADD: '6a64bfd90021763084f9',
  BKK: '6a64bfd9002ec2d59217',
  BKK_SARPRAS: '6a64bfd9002ec2d59217',
  BHPR: '6a64bfda0009880010bb',
};

export async function POST(request: NextRequest) {
  // Auth Guard: Hanya ADMIN yang dapat mengunggah scan TTE dan mencairkan transaksi
  const auth = await verifyAuth(request, ['ADMIN']);
  if (!auth.authorized) return auth.response!;

  const client = await pgPool.connect();
  let inTransaction = false;

  try {
    const formData = await request.formData();
    const transactionId = formData.get('transaction_id') as string;
    const file = formData.get('file') as File | null;

    if (!transactionId || !file) {
      return NextResponse.json({ error: 'transaction_id dan file wajib dikirim.' }, { status: 400 });
    }

    await client.query('BEGIN');
    inTransaction = true;

    // 1. Kunci baris transaksi (FOR UPDATE) untuk mencegah double-disbursement
    const trxRes = await client.query<{
      $id: string;
      desa_id: string | null;
      pagu: string | null;
      pagu_id: string | null;
      jenis_dana: string | null;
      status_verifikasi: string | null;
      status: string | null;
      nominal_pengajuan: number | null;
      nominal_net: number | null;
      nominal_pencairan_net: number | null;
    }>('SELECT * FROM transaksi_pencairan WHERE "$id" = $1 FOR UPDATE', [transactionId]);

    if (trxRes.rows.length === 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return NextResponse.json({ error: 'Transaksi tidak ditemukan.' }, { status: 404 });
    }

    const currentDoc = trxRes.rows[0];
    const currentStatus = currentDoc.status_verifikasi || currentDoc.status || 'DRAFT';

    if (currentStatus === 'CAIR') {
      await client.query('ROLLBACK');
      inTransaction = false;
      return NextResponse.json(
        { error: 'Transaksi sudah berstatus CAIR. Dokumen scan TTE tidak dapat ditimpa.' },
        { status: 409 }
      );
    }

    if (currentStatus !== 'DISETUJUI') {
      await client.query('ROLLBACK');
      inTransaction = false;
      return NextResponse.json(
        { error: `Transaksi harus berstatus DISETUJUI sebelum unggah scan TTE (status saat ini: ${currentStatus}).` },
        { status: 400 }
      );
    }

    // 2. Simpan berkas scan ke storage lokal
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const uploadResult = await uploadScanDocument(buffer, file.name, file.type);
    logger.info('TRANSACTIONS_UPLOAD', `File saved locally: ${uploadResult.fileId}`);

    const netAmount =
      currentDoc.nominal_pencairan_net ?? currentDoc.nominal_net ?? currentDoc.nominal_pengajuan ?? 0;
    const realizationIncrement = currentDoc.nominal_pengajuan ?? netAmount;

    // 3. Perbarui status transaksi menjadi CAIR
    await client.query(
      `UPDATE transaksi_pencairan
       SET status_verifikasi = 'CAIR',
           status = 'CAIR',
           file_kuitansi_id = $1,
           nominal_pencairan_net = $2,
           "$updatedAt" = NOW()
       WHERE "$id" = $3`,
      [uploadResult.fileId, netAmount, transactionId]
    );

    // 4. Sinkronisasi realisasi_kumulatif & sisa_pagu di pagu_alokasi secara atomik
    let targetPaguId = currentDoc.pagu_id || currentDoc.pagu;
    if (!targetPaguId && currentDoc.desa_id) {
      const sumberId = SUMBER_DANA_MAP[currentDoc.jenis_dana || 'ADD'];
      const paguLookup = sumberId
        ? await client.query<{ $id: string }>(
            'SELECT "$id" FROM pagu_alokasi WHERE desa = $1 AND sumber_dana = $2 LIMIT 1',
            [currentDoc.desa_id, sumberId]
          )
        : await client.query<{ $id: string }>(
            'SELECT "$id" FROM pagu_alokasi WHERE desa = $1 LIMIT 1',
            [currentDoc.desa_id]
          );
      targetPaguId = paguLookup.rows[0]?.$id || null;
    }

    let updatedPagu: { paguId: string; realisasi_kumulatif: number; sisa_pagu: number } | null = null;
    if (targetPaguId) {
      const paguRes = await client.query<{
        $id: string;
        pagu_total: number | null;
        total_pagu_bruto: number | null;
        realisasi_kumulatif: number | null;
      }>('SELECT "$id", pagu_total, total_pagu_bruto, realisasi_kumulatif FROM pagu_alokasi WHERE "$id" = $1 FOR UPDATE', [
        targetPaguId,
      ]);

      if (paguRes.rows.length > 0) {
        const pagu = paguRes.rows[0];
        const totalPagu = Number(pagu.pagu_total || pagu.total_pagu_bruto || 0);
        const newRealisasi = Number(pagu.realisasi_kumulatif || 0) + Number(realizationIncrement);
        const newSisa = Math.max(0, totalPagu - newRealisasi);

        await client.query(
          `UPDATE pagu_alokasi
           SET realisasi_kumulatif = $1,
               sisa_pagu = $2,
               "$updatedAt" = NOW()
           WHERE "$id" = $3`,
          [newRealisasi, newSisa, targetPaguId]
        );
        updatedPagu = { paguId: targetPaguId, realisasi_kumulatif: newRealisasi, sisa_pagu: newSisa };
      }
    }

    await client.query('COMMIT');
    inTransaction = false;

    logger.info('TRANSACTIONS_UPLOAD', `Transaction ${transactionId} CAIR, pagu synced`, updatedPagu);

    return NextResponse.json({
      status: 'success',
      message: 'Dokumen scan TTE basah berhasil diunggah dan diverifikasi! Status pencairan diaktifkan.',
      fileUrl: uploadResult.fileUrl,
      paguSync: updatedPagu,
    });
  } catch (err: unknown) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => {});
    }
    logger.error('TRANSACTIONS_UPLOAD_ERROR', 'Failed to ingest printed document', err);
    const message = err instanceof Error ? err.message : 'Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    client.release();
  }
}
