#!/usr/bin/env node
/**
 * Seed default ADMIN dan USER akun lokal ke tabel `users` di PostgreSQL `sipdades_db`.
 * Password default dapat di-override via env SEED_ADMIN_PASSWORD / SEED_USER_PASSWORD.
 */
const crypto = require('crypto');
const { Pool } = require('pg');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

async function main() {
  const pool = new Pool(
    process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL }
      : {
          host: process.env.PGHOST || '/var/run/postgresql',
          port: Number(process.env.PGPORT || 5433),
          database: process.env.PGDATABASE || 'sipdades_db',
          user: process.env.PGUSER || 'aseps',
        }
  );

  const adminPass = process.env.SEED_ADMIN_PASSWORD || 'BakeudaAdmin#2026';
  const userPass = process.env.SEED_USER_PASSWORD || 'BakeudaUser#2026';

  const accounts = [
    {
      id: 'usr_admin_default',
      email: 'admin@sipdades.go.id',
      name: 'Administrator Bakeuda',
      password_hash: hashPassword(adminPass),
      role: 'ADMIN',
    },
    {
      id: 'usr_user_default',
      email: 'user@sipdades.go.id',
      name: 'Operator Pelaksana',
      password_hash: hashPassword(userPass),
      role: 'USER',
    },
  ];

  for (const acc of accounts) {
    await pool.query(
      `INSERT INTO users ("$id", email, name, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, is_active = TRUE`,
      [acc.id, acc.email, acc.name, acc.password_hash, acc.role]
    );
  }

  const res = await pool.query('SELECT "$id", email, name, role, is_active FROM users ORDER BY role ASC');
  console.log('Seeded users:', res.rows);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
