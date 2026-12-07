import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/authMiddleware';

export async function GET(request: NextRequest) {
  const auth = await verifyAuth(request, ['ADMIN', 'USER']);
  if (!auth.authorized || !auth.context) {
    return auth.response!;
  }

  return NextResponse.json({
    status: 'success',
    user: auth.context,
  });
}
