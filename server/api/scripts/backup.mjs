/**
 * 数据库备份：VACUUM INTO 生成一致性快照，保留最近 N 份。
 * 由 systemd timer 每天调用：docker run --rm -v /srv/openreel/api/data:/data node:22-alpine node --experimental-sqlite /app/scripts/backup.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { openDb, backupDb } from '../src/db.mjs';
import { config } from '../src/config.mjs';

const KEEP = Number(process.env.BACKUP_KEEP || 14);
const dir = path.join(config.dataDir, 'backups');
fs.mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
const target = path.join(dir, `openreel-${stamp}.db`);

const db = openDb(config.dbPath);
try {
  backupDb(db, target);
  const size = fs.statSync(target).size;
  console.log(`[backup] 完成 ${target} (${(size / 1024 / 1024).toFixed(2)} MB)`);
} finally {
  db.close();
}

// 清理旧备份
const files = fs
  .readdirSync(dir)
  .filter((f) => /^openreel-.*\.db$/.test(f))
  .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t);
for (const { f } of files.slice(KEEP)) {
  fs.unlinkSync(path.join(dir, f));
  console.log(`[backup] 清理旧备份 ${f}`);
}
