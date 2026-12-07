import { NextRequest, NextResponse } from 'next/server';
import { pgPool } from '@/lib/pgDb';
import {
  SESSION_COOKIE_NAME,
  SimpleRole,
  signSessionToken,
  verifyPassword,
} from '@/lib/authMiddleware';
import { rateLimit } from '@/utils/rateLimit';
import { logger } from '@/utils/logger';

export async function POST(request: NextRequest) {
  try {
    const cfIp = request.headers.get('cf-connecting-ip');
    const fwdIp = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const clientIp = cfIp || fwdIp || 'unknown';

    const limit = await rateLimit(`login:${clientIp}`, 10, 60 * 1000);
    if (!limit.success) {
      logger.warn('AUTH_LOGIN', 'Rate limit login terlampaui', { clientIp });
      return NextResponse.json(
        { error: 'Terlalu banyak percobaan login. Silakan coba lagi dalam 1 menit.' },
        { status: 429 }
      );
    }

    const body = (await request.json()) as { email?: string; password?: string };
    const email = (body.email || '').trim().toLowerCase();
    const password = body.password || '';

    if (!email || !password) {
      return NextResponse.json({ error: 'Email dan password wajib diisi.' }, { status: 400 });
    }

    const res = await pgPool.query<{
      $id: string;
      email: string;
      name: string;
      password_hash: string;
      role: SimpleRole;
      is_active: boolean;
    }>(
      'SELECT "$id", email, name, password_hash, role, is_active FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );

    const user = res.rows[0];
    if (!user || !user.is_active || !verifyPassword(password, user.password_hash)) {
      return NextResponse.json({ error: 'Email atau password salah.' }, { status: 401 });
    }

    const token = signSessionToken({
      sub: user.$id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    const response = NextResponse.json({
      status: 'success',
      user: {
        userId: user.$id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });

    response.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      path: '/',
      maxAge: 60 * 60 * 12,
    });

    logger.info('AUTH_LOGIN', `User login berhasil: ${user.email} (${user.role})`);
    return response;
  } catch (error: unknown) {
    logger.error('AUTH_LOGIN', 'Gagal memproses login', error);
    return NextResponse.json({ error: 'Terjadi kesalahan saat login.' }, { status: 500 });
  }
}
