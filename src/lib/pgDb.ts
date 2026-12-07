import { Pool } from 'pg';
import crypto from 'crypto';

const ALLOWED_TABLES = new Set([
  'master_desa',
  'master_sumber_dana',
  'pagu_alokasi',
  'transaksi_pencairan',
  'kwitansi_cetak',
  'potongan_bpjs_bulanan',
  'master_regulasi',
  'staging_master_regulasi',
  'audit_log_regulasi',
  'rate_limit',
  'admin_settings',
]);

function assertValidTable(table: string): string {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`Tabel tidak terdaftar atau tidak diizinkan: ${table}`);
  }
  return `"${table}"`;
}

function assertValidColumn(col: string): string {
  if (!/^[a-zA-Z0-9_$]+$/.test(col)) {
    throw new Error(`Nama kolom tidak valid: ${col}`);
  }
  return `"${col}"`;
}

function createNotFoundError(message: string): Error & { code: number } {
  const err = new Error(message) as Error & { code: number };
  err.code = 404;
  return err;
}

const globalForPg = globalThis as unknown as { __sipdadesPgPool?: Pool };

export const pgPool: Pool =
  globalForPg.__sipdadesPgPool ??
  new Pool(
    process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL }
      : {
          host: process.env.PGHOST || '/var/run/postgresql',
          port: Number(process.env.PGPORT || 5433),
          database: process.env.PGDATABASE || 'sipdades_db',
          user: process.env.PGUSER || 'aseps',
          password: process.env.PGPASSWORD || undefined,
        }
  );

if (process.env.NODE_ENV !== 'production') {
  globalForPg.__sipdadesPgPool = pgPool;
}

export type PgQueryClause =
  | { type: 'equal'; field: string; value: unknown }
  | { type: 'greaterThan'; field: string; value: unknown }
  | { type: 'lessThan'; field: string; value: unknown }
  | { type: 'orderDesc'; field: string }
  | { type: 'limit'; value: number };

export const Query = {
  equal: (field: string, value: unknown): PgQueryClause => ({ type: 'equal', field, value }),
  greaterThan: (field: string, value: unknown): PgQueryClause => ({ type: 'greaterThan', field, value }),
  lessThan: (field: string, value: unknown): PgQueryClause => ({ type: 'lessThan', field, value }),
  orderDesc: (field: string): PgQueryClause => ({ type: 'orderDesc', field }),
  limit: (value: number): PgQueryClause => ({ type: 'limit', value }),
};

export const ID = {
  unique: (): string => crypto.randomBytes(10).toString('hex'),
};

export interface PgDocument {
  $id: string;
  $createdAt?: string | Date;
  $updatedAt?: string | Date;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

export class PgDatabases {
  async get(dbId: string): Promise<{ $id: string; name: string }> {
    await pgPool.query('SELECT 1');
    return { $id: dbId, name: dbId };
  }

  async list(): Promise<{ total: number; databases: Array<{ $id: string; name: string }> }> {
    await pgPool.query('SELECT 1');
    return { total: 1, databases: [{ $id: 'sipdades_db', name: 'sipdades_db' }] };
  }
  async listDocuments(
    _dbId: string,
    collectionId: string,
    queries: PgQueryClause[] = []
  ): Promise<{ total: number; documents: PgDocument[] }> {
    const tableSql = assertValidTable(collectionId);
    const whereParts: string[] = [];
    const params: unknown[] = [];
    let orderBySql = '';
    let limitVal = 25;

    for (const q of queries) {
      if (q.type === 'equal') {
        const colSql = assertValidColumn(q.field);
        if (Array.isArray(q.value)) {
          params.push(q.value);
          whereParts.push(`${colSql} = ANY($${params.length})`);
        } else {
          params.push(q.value);
          whereParts.push(`${colSql} = $${params.length}`);
        }
      } else if (q.type === 'greaterThan') {
        const colSql = assertValidColumn(q.field);
        params.push(q.value);
        whereParts.push(`${colSql} > $${params.length}`);
      } else if (q.type === 'lessThan') {
        const colSql = assertValidColumn(q.field);
        params.push(q.value);
        whereParts.push(`${colSql} < $${params.length}`);
      } else if (q.type === 'orderDesc') {
        const colSql = assertValidColumn(q.field);
        orderBySql = `ORDER BY ${colSql} DESC`;
      } else if (q.type === 'limit') {
        limitVal = Math.max(1, Math.min(5000, Number(q.value) || 25));
      }
    }

    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const countRes = await pgPool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM ${tableSql} ${whereSql}`,
      params
    );

    const effectiveOrderBy = orderBySql || 'ORDER BY "$createdAt" ASC, "$id" ASC';
    const dataParams = [...params, limitVal];
    const rowsRes = await pgPool.query<PgDocument>(
      `SELECT * FROM ${tableSql} ${whereSql} ${effectiveOrderBy} LIMIT $${dataParams.length}`,
      dataParams
    );

    return {
      total: countRes.rows[0]?.total ?? 0,
      documents: rowsRes.rows,
    };
  }

  async getDocument(_dbId: string, collectionId: string, documentId: string): Promise<PgDocument> {
    const tableSql = assertValidTable(collectionId);
    const res = await pgPool.query<PgDocument>(
      `SELECT * FROM ${tableSql} WHERE "$id" = $1 LIMIT 1`,
      [documentId]
    );
    if (res.rows.length === 0) {
      throw createNotFoundError(`Document ${documentId} not found in ${collectionId}`);
    }
    return res.rows[0];
  }

  async createDocument(
    _dbId: string,
    collectionId: string,
    documentId: string,
    data: Record<string, unknown>
  ): Promise<PgDocument> {
    const tableSql = assertValidTable(collectionId);
    const docId = !documentId || documentId === 'unique()' ? ID.unique() : documentId;

    const cols: string[] = ['"$id"'];
    const placeholders: string[] = ['$1'];
    const params: unknown[] = [docId];

    for (const [key, val] of Object.entries(data)) {
      if (key === '$id' || key === '$createdAt' || key === '$updatedAt' || val === undefined) continue;
      cols.push(assertValidColumn(key));
      params.push(val);
      placeholders.push(`$${params.length}`);
    }

    const res = await pgPool.query<PgDocument>(
      `INSERT INTO ${tableSql} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      params
    );
    return res.rows[0];
  }

  async updateDocument(
    _dbId: string,
    collectionId: string,
    documentId: string,
    data: Record<string, unknown>
  ): Promise<PgDocument> {
    const tableSql = assertValidTable(collectionId);
    const sets: string[] = ['"$updatedAt" = NOW()'];
    const params: unknown[] = [];

    for (const [key, val] of Object.entries(data)) {
      if (key === '$id' || key === '$createdAt' || key === '$updatedAt' || val === undefined) continue;
      params.push(val);
      sets.push(`${assertValidColumn(key)} = $${params.length}`);
    }

    params.push(documentId);
    const res = await pgPool.query<PgDocument>(
      `UPDATE ${tableSql} SET ${sets.join(', ')} WHERE "$id" = $${params.length} RETURNING *`,
      params
    );
    if (res.rows.length === 0) {
      throw createNotFoundError(`Document ${documentId} not found in ${collectionId}`);
    }
    return res.rows[0];
  }

  async deleteDocument(_dbId: string, collectionId: string, documentId: string): Promise<void> {
    const tableSql = assertValidTable(collectionId);
    const res = await pgPool.query(`DELETE FROM ${tableSql} WHERE "$id" = $1`, [documentId]);
    if (res.rowCount === 0) {
      throw createNotFoundError(`Document ${documentId} not found in ${collectionId}`);
    }
  }
}

export const databases = new PgDatabases();
