/**
 * SQLite 存储层（node:sqlite，Node 22 内置，零原生依赖）。
 *
 * 为什么不是 PostgreSQL：目标机器 1.6GB 内存、已有 quizgo 的 PG+Redis+API 在跑，
 * 再加一个 PG 实例有 OOM 风险；本项目用户数据量很小（每用户 30~150KB），
 * SQLite + WAL 完全够用，备份就是一次 VACUUM INTO。
 *
 * 结构变更必须走 MIGRATIONS：只允许追加，不允许修改已发布条目。
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  {
    version: 1,
    name: 'init_account_membership_sync',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        status        TEXT NOT NULL DEFAULT 'active',   -- active | deleted
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        deleted_at    TEXT
      );

      CREATE TABLE IF NOT EXISTS devices (
        id               TEXT PRIMARY KEY,
        user_id          TEXT NOT NULL,
        fingerprint_hash TEXT NOT NULL,
        platform         TEXT,
        name             TEXT,
        created_at       TEXT NOT NULL,
        last_seen_at     TEXT,
        revoked_at       TEXT,
        UNIQUE (user_id, fingerprint_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id, revoked_at);

      CREATE TABLE IF NOT EXISTS sessions (
        id                TEXT PRIMARY KEY,
        user_id           TEXT NOT NULL,
        device_id         TEXT,
        access_hash       TEXT NOT NULL,
        access_expires_at TEXT NOT NULL,
        refresh_hash      TEXT NOT NULL,
        refresh_expires_at TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        last_used_at      TEXT,
        revoked_at        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_refresh ON sessions(refresh_hash);
      CREATE INDEX IF NOT EXISTS idx_sessions_access ON sessions(access_hash);
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked_at);

      CREATE TABLE IF NOT EXISTS email_codes (
        id          TEXT PRIMARY KEY,
        email       TEXT NOT NULL,
        purpose     TEXT NOT NULL,          -- register | reset
        code_hash   TEXT NOT NULL,
        ip          TEXT,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose, created_at);

      CREATE TABLE IF NOT EXISTS entitlements (
        id         TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        plan       TEXT NOT NULL,           -- trial | code | manual
        starts_at  TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        source     TEXT,
        note       TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entitlements_user ON entitlements(user_id, expires_at);

      CREATE TABLE IF NOT EXISTS redeem_codes (
        code       TEXT PRIMARY KEY,
        plan       TEXT NOT NULL DEFAULT 'code',
        days       INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT,
        note       TEXT,
        used_by    TEXT,
        used_at    TEXT
      );

      CREATE TABLE IF NOT EXISTS trial_grants (
        fingerprint_hash TEXT PRIMARY KEY,
        user_id          TEXT,
        created_at       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_codes (
        code        TEXT PRIMARY KEY,
        fingerprint_hash TEXT NOT NULL,
        platform    TEXT,
        name        TEXT,
        status      TEXT NOT NULL DEFAULT 'pending', -- pending | approved | consumed | expired
        user_id     TEXT,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        approved_at TEXT,
        consumed_at TEXT
      );

      -- 用户数据同步：一表容纳所有 kind，按 (user_id, kind, entity_key) 唯一
      CREATE TABLE IF NOT EXISTS sync_records (
        user_id    TEXT NOT NULL,
        kind       TEXT NOT NULL,           -- favorite|history|line_progress|dislike|hidden_genre|settings
        entity_key TEXT NOT NULL,           -- fingerprint|fp|season|episode|setting 等
        payload    TEXT,
        deleted    INTEGER NOT NULL DEFAULT 0,
        rev        INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, kind, entity_key)
      );
      CREATE INDEX IF NOT EXISTS idx_sync_records_rev ON sync_records(user_id, rev);

      CREATE TABLE IF NOT EXISTS user_revs (
        user_id TEXT PRIMARY KEY,
        rev     INTEGER NOT NULL DEFAULT 0
      );

      -- 未收录影片的展示信息：新设备打开就能看到「云端继续观看」的片名海报
      CREATE TABLE IF NOT EXISTS media_stubs (
        user_id    TEXT NOT NULL,
        media_key  TEXT NOT NULL,
        title      TEXT,
        year       INTEGER,
        type       TEXT,
        poster_url TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, media_key)
      );

      CREATE TABLE IF NOT EXISTS admin_audit (
        id         TEXT PRIMARY KEY,
        admin      TEXT,
        action     TEXT NOT NULL,
        target     TEXT,
        detail     TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
];

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  const current = db.prepare('PRAGMA user_version').get().user_version || 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
      console.log(`[db] migrated to v${m.version}: ${m.name}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`迁移 v${m.version} 失败: ${err.message}`);
    }
  }
  return db;
}

/** 高频语句缓存，避免每请求重新 prepare。 */
export function createQueries(db) {
  const cache = new Map();
  const prep = (sql) => {
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };
  return {
    get: (sql, ...params) => prep(sql).get(...params),
    all: (sql, ...params) => prep(sql).all(...params),
    run: (sql, ...params) => prep(sql).run(...params),
    exec: (sql) => db.exec(sql),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    },
    raw: db,
  };
}

/** 备份：VACUUM INTO 生成一致性快照（WAL 下也安全），不阻塞读。 */
export function backupDb(db, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
}
