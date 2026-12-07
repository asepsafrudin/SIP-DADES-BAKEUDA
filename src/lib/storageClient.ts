import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { logger } from '@/utils/logger';

export const BUCKET_KUITANSI = 'kuitansi_storage';
const UPLOADS_DIR = path.resolve(process.cwd(), 'storage', 'uploads', BUCKET_KUITANSI);

export async function ensureStorageBucket(): Promise<void> {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
}

export async function uploadScanDocument(
  fileBuffer: Buffer,
  fileName: string,
  mimeType: string = 'application/pdf'
): Promise<{ fileId: string; fileUrl: string }> {
  await ensureStorageBucket();

  const rawExt = path.extname(fileName || '').toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : mimeType.includes('png') ? '.png' : '.pdf';
  const fileId = `${crypto.randomBytes(10).toString('hex')}${safeExt}`;
  const targetPath = path.resolve(UPLOADS_DIR, fileId);

  if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
    throw new Error('Invalid storage target path');
  }

  await fs.writeFile(targetPath, fileBuffer);
  const fileUrl = `/api/storage/${encodeURIComponent(fileId)}`;

  logger.info('STORAGE_CLIENT', `Saved scan document locally: ${fileName}`, { fileId, bytes: fileBuffer.length });
  return { fileId, fileUrl };
}

export async function readLocalScanDocument(fileId: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (!/^[a-f0-9]{20}\.[a-z0-9]{1,8}$/.test(fileId)) {
    return null;
  }

  const targetPath = path.resolve(UPLOADS_DIR, fileId);
  if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
    return null;
  }

  try {
    const buffer = await fs.readFile(targetPath);
    const ext = path.extname(fileId).toLowerCase();
    const contentType =
      ext === '.png' ? 'image/png'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.webp' ? 'image/webp'
      : 'application/pdf';
    return { buffer, contentType };
  } catch {
    return null;
  }
}
