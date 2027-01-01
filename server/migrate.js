import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env.local') });
dotenv.config({ path: path.join(root, '.env') });

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env before running migrations.');
const here = path.dirname(fileURLToPath(import.meta.url));
const sql = await fs.readFile(path.join(here, 'schema.sql'), 'utf8');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined });
try { await pool.query(sql); console.log('Commerce schema is ready.'); }
finally { await pool.end(); }
