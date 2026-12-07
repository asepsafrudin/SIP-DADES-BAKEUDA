import { NextRequest, NextResponse } from 'next/server';
import { pgPool } from '@/lib/pgDb';
import { verifyAuth } from '@/lib/authMiddleware';
import { logger } from '@/utils/logger';

export async function GET(request: NextRequest) {
  const auth = await verifyAuth(request, ['SUPER_ADMIN', 'BAKEUDA', 'DINSOS', 'KECAMATAN', 'DESA']);
  if (!auth.authorized) return auth.response!;

  try {
    const [desaCountRes, paguSummaryRes, sumberDanaRes] = await Promise.all([
      pgPool.query<{ total: number }>('SELECT COUNT(*)::int AS total FROM master_desa'),
      pgPool.query<{ jenis_dana: string; total_pagu: number; total_realisasi: number }>(`
        SELECT
          COALESCE(NULLIF(p.jenis_dana, ''), s.kode_sumber, 'Lainnya') AS jenis_dana,
          COALESCE(SUM(COALESCE(p.pagu_total, p.total_pagu_bruto, 0)), 0)::float AS total_pagu,
          COALESCE(SUM(COALESCE(p.realisasi_kumulatif, 0)), 0)::float AS total_realisasi
        FROM pagu_alokasi p
        LEFT JOIN master_sumber_dana s ON s."$id" = p.sumber_dana
        GROUP BY 1
        ORDER BY 1
      `),
      pgPool.query<{ $id: string; kode_sumber: string; nama_sumber: string }>(
        'SELECT "$id", kode_sumber, nama_sumber FROM master_sumber_dana ORDER BY kode_sumber ASC'
      ),
    ]);

    return NextResponse.json({
      status: 'success',
      totalDesa: desaCountRes.rows[0]?.total ?? 0,
      paguData: paguSummaryRes.rows,
      sumberDanaList: sumberDanaRes.rows.map((s) => ({ id: s.$id, nama: s.nama_sumber })),
    });
  } catch (error: unknown) {
    logger.error('DASHBOARD_SUMMARY_API', 'Gagal memuat ringkasan dashboard', error);
    const message = error instanceof Error ? error.message : 'Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
