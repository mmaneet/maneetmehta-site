import pg from 'pg';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const { DATABASE_URL, BACKUP_DIR = '/backups' } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL must be set');

pg.types.setTypeParser(1082, String); // date: keep 2026-12-23, not a timestamp
pg.types.setTypeParser(1700, Number); // numeric
pg.types.setTypeParser(20, Number); // bigint

// A fresh connection each time, so nothing the agent runs can leak into the next query.
export async function sql(text, values) {
  const client = new pg.Client({ connectionString: DATABASE_URL, statement_timeout: 60_000 });
  client.on('error', () => {});
  await client.connect();
  try { return await client.query(text, values); } finally { client.end().catch(() => {}); }
}
// Rows, or the error in their place: one broken part never takes down the rest.
export const rows = (text, values) => sql(text, values).then(r => [r].flat().at(-1).rows, e => ({ error: e.message }));

const backups = async () => (await fs.readdir(BACKUP_DIR)).filter(f => /^\d{4}-\d\d-\d\d\.dump$/.test(f)).sort();
export const lastBackup = () => backups().then(b => b.at(-1)?.slice(0, 10), () => undefined);

// Nightly dump to a volume that the database server, and so the agent, cannot reach.
// Checked every 10 minutes, so a restart never skips a night. Old dumps go only after a good one.
async function backup() {
  const day = days => new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) + '.dump';
  const have = await backups();
  if (have.includes(day(0)) || (have.length && new Date().getUTCHours() < 8)) return;
  const tmp = `${BACKUP_DIR}/partial`;
  await promisify(execFile)('pg_dump', ['-Fc', '--no-owner', '-f', tmp, DATABASE_URL]);
  await fs.rename(tmp, `${BACKUP_DIR}/${day(0)}`);
  for (const old of have.filter(f => f < day(14))) await fs.unlink(`${BACKUP_DIR}/${old}`);
  console.log('backup', day(0));
}
export function startBackups() {
  const run = () => backup().catch(e => console.error('backup failed:', e.stderr || e.code || 'unknown'));
  run();
  setInterval(run, 600_000);
}
