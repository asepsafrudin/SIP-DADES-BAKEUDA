import { NextRequest, NextResponse } from 'next/server';
import { readLocalScanDocument } from '@/lib/storageClient';
import { verifyAuth } from '@/lib/authMiddleware';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ fileId: string }> }
) {
  const auth = await verifyAuth(request, ['SUPER_ADMIN', 'BAKEUDA', 'DINSOS', 'KECAMATAN', 'DESA']);
  if (!auth.authorized) return auth.response!;

  const { fileId } = await context.params;
  const doc = await readLocalScanDocument(fileId);
  if (!doc) {
    return NextResponse.json({ error: 'Berkas tidak ditemukan.' }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(doc.buffer), {
    status: 200,
    headers: {
      'Content-Type': doc.contentType,
      'Content-Disposition': `inline; filename="${fileId}"`,
    },
  });
}
