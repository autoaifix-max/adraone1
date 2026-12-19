'use strict';
/** Local backup/restore for the SQLite database ONLY. Backup uses VACUUM INTO
 * (consistent snapshot). Restore copies a backup over the target path after
 * integrity check.
 * On Postgres (Neon/Vercel) this is disabled with a clear error: use Neon's
 * point-in-time restore / branch backups or pg_dump against DATABASE_URL —
 * there is no local file to snapshot on serverless.
 * CLI: node src/backup.js backup [path] | restore <backup> [target] */
const fs = require('node:fs'); const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const POSTGRES_BACKUP_MSG =
  'النسخ الاحتياطي المحلي متاح لـSQLite فقط. في Postgres/Neon استخدم استعادة Neon ' +
  'النقطية (PITR) أو pg_dump عبر DATABASE_URL؛ لا يوجد ملف محلي على Vercel.';

async function backupDb(db, dest) {
  if (db.engine !== 'sqlite') {
    const e = new Error(POSTGRES_BACKUP_MSG); e.code = 'BACKUP_POSTGRES'; throw e;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) fs.rmSync(dest);
  await db.prepare('VACUUM INTO ?').run(dest);
  return dest;
}
function verifyBackup(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const integrity = db.prepare('PRAGMA integrity_check').get();
  const tables = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table'").get().c;
  db.close();
  return { ok: Object.values(integrity)[0] === 'ok', tables };
}
function restoreDb(backup, target) {
  const v = verifyBackup(backup); if (!v.ok) throw new Error('ملف النسخة الاحتياطية غير سليم');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(backup, target);
  return v;
}
if (require.main === module) {
  (async () => {
    const [cmd, a, b] = process.argv.slice(2);
    const dataDir = process.env.ADRA_DATA_DIR || path.join(__dirname, '..', 'data');
    const { openDb, databaseUrl } = require('./db');
    if (cmd === 'backup') {
      const db = openDb(); // throws clearly in production without DATABASE_URL
      try {
        const dest = a || path.join(dataDir, 'backups', `adra-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
        console.log('backup:', await backupDb(db, dest), verifyBackup(dest));
      } finally { await db.close(); }
    } else if (cmd === 'restore' && a) {
      if (databaseUrl()) throw new Error(POSTGRES_BACKUP_MSG);
      console.log('restored:', restoreDb(a, b || path.join(dataDir, 'adra.db')));
    } else { console.error('usage: node src/backup.js backup [path] | restore <backup> [target]'); process.exit(1); }
  })().catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = { backupDb, verifyBackup, restoreDb, POSTGRES_BACKUP_MSG };
