import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { logger } from '@/utils/logger';

export type SimpleRole = 'ADMIN' | 'USER';
export type UserRole = SimpleRole | 'SUPER_ADMIN' | 'DESA' | 'KECAMATAN' | 'DINSOS' | 'BAKEUDA';

export const SESSION_COOKIE_NAME = 'sipdades_session';

const ALL_VALID_ROLES: readonly UserRole[] = [
  'ADMIN',
  'USER',
  'SUPER_ADMIN',
  'DESA',
  'KECAMATAN',
  'DINSOS',
  'BAKEUDA',
];

export interface AuthContext {
  userId: string;
  role: SimpleRole;
  email?: string;
  name?: string;
}

function getAuthSecret(): string | null {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  if (process.env.NODE_ENV !== 'production') {
    return 'sipdades-local-dev-secret-change-in-prod';
  }
  return null;
}

function normalizeRole(role: string): SimpleRole {
  const upper = role.toUpperCase();
  if (upper === 'ADMIN' || upper === 'SUPER_ADMIN') return 'ADMIN';
  return 'USER';
}

function isValidRole(value: string | null): value is UserRole {
  return value !== null && (ALL_VALID_ROLES as readonly string[]).includes(value.toUpperCase());
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signSessionToken(payload: { sub: string; email: string; name: string; role: SimpleRole }): string {
  const secret = getAuthSecret();
  if (!secret) throw new Error('AUTH_SECRET belum dikonfigurasi.');

  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 12; // 12 jam
  const body = Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifySessionToken(
  token: string,
  secret: string
): { sub?: string; email?: string; name?: string; role?: string; exp?: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as {
      sub?: string;
      email?: string;
      name?: string;
      role?: string;
      exp?: number;
    };
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function isRoleAllowed(role: SimpleRole, allowedRoles?: UserRole[]): boolean {
  if (!allowedRoles || allowedRoles.length === 0) return true;
  if (role === 'ADMIN') return true;
  // USER diizinkan bila endpoint menerima USER atau peran operasional non-admin (DESA/KECAMATAN/DINSOS)
  return allowedRoles.some((r) => r === 'USER' || r === 'DESA' || r === 'KECAMATAN' || r === 'DINSOS');
}

/**
 * Validates request authentication (HttpOnly Cookie or Authorization Bearer) and 2-role RBAC (ADMIN | USER).
 */
export async function verifyAuth(
  req: NextRequest,
  allowedRoles?: UserRole[]
): Promise<{ authorized: boolean; context?: AuthContext; response?: NextResponse }> {
  try {
    const authHeader = req.headers.get('authorization');
    const cookieToken = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    const roleHeader = req.headers.get('x-user-role');
    const allowHeaderBypass =
      process.env.NODE_ENV !== 'production' &&
      process.env.ALLOW_DEV_AUTH_BYPASS !== 'false' &&
      (roleHeader !== null || process.env.ALLOW_DEV_AUTH_BYPASS === 'true');

    const rawToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7).trim()
        : cookieToken || null;

    let role: SimpleRole | null = null;
    let userId = 'system-user';
    let email: string | undefined;
    let name: string | undefined;

    if (rawToken) {
      const secret = getAuthSecret();
      if (!secret) {
        return {
          authorized: false,
          response: NextResponse.json({ error: 'AUTH_SECRET belum dikonfigurasi.' }, { status: 500 }),
        };
      }
      const payload = verifySessionToken(rawToken, secret);
      if (!payload) {
        return {
          authorized: false,
          response: NextResponse.json({ error: 'Sesi tidak valid atau telah kedaluwarsa.' }, { status: 401 }),
        };
      }
      userId = payload.sub || 'jwt-user';
      email = payload.email;
      name = payload.name;
      role = normalizeRole(payload.role || 'USER');
    } else if (allowHeaderBypass) {
      if (roleHeader !== null && !isValidRole(roleHeader)) {
        return {
          authorized: false,
          response: NextResponse.json({ error: `Role header '${roleHeader}' tidak valid.` }, { status: 403 }),
        };
      }
      role = roleHeader ? normalizeRole(roleHeader) : 'ADMIN';
      logger.warn('AUTH_MIDDLEWARE', 'Dev header auth bypass aktif (non-production)', { role });
    } else {
      return {
        authorized: false,
        response: NextResponse.json(
          { error: 'Silakan login terlebih dahulu.' },
          { status: 401 }
        ),
      };
    }

    if (!isRoleAllowed(role, allowedRoles)) {
      logger.warn('AUTH_MIDDLEWARE', 'Akses ditolak (RBAC Violation)', { userId, role, required: allowedRoles });
      return {
        authorized: false,
        response: NextResponse.json(
          { error: `Akses ditolak. Peran '${role}' tidak memiliki izin untuk tindakan ini.` },
          { status: 403 }
        ),
      };
    }

    return {
      authorized: true,
      context: { userId, role, email, name },
    };
  } catch (error: unknown) {
    logger.error('AUTH_MIDDLEWARE', 'Verifikasi Auth Gagal', error);
    return {
      authorized: false,
      response: NextResponse.json({ error: 'Sesi tidak valid atau telah kedaluwarsa' }, { status: 401 }),
    };
  }
}
