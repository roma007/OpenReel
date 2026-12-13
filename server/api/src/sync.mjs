/**
 * 云同步接口（P3）：收藏 / 观看进度 / 线路进度 / 不喜欢 / 隐藏分类 / 设置。
 *
 * 设计要点：
 * - 服务端只存「用户行为数据」，片库（media / media_source / episode / play_source）永不上传；
 * - 跨端主键由客户端决定（entity_key），服务端不解析业务结构，只做版本与冲突裁决；
 * - 权威版本是服务端单调递增的 rev（每个用户一条 user_revs），不使用设备时钟；
 * - 删除写墓碑（deleted=1）保留 90 天，让其它设备能收到删除事件；
 * - 会员闸门只在这里校验：非会员返回 402，客户端不持有可信判断。
 */

import { activeEntitlement, requireSession } from './auth.mjs';
import { config } from './config.mjs';
import { hashFingerprint, nowIso } from './crypto.mjs';
import { HttpError, readJson, sendJson } from './http.mjs';

/** 允许同步的数据种类。新增种类必须同步升客户端 kind 白名单。 */
const KINDS = new Set(['favorite', 'history', 'line_progress', 'dislike', 'hidden_genre', 'settings']);

const MAX_CHANGES_PER_PUSH = 500;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_KEY_LEN = 320;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const TOMBSTONE_TTL_DAYS = 90;

/**
 * 设备校验：只用设备指纹（客户端本来就有），服务端比对哈希。
 * 被踢下线的设备（revoked_at 非空）不能同步，必须重新登录。
 */
function requireDevice(q, userId, device) {
  const fingerprint = String(device?.fingerprint || '').trim();
  if (fingerprint.length < 8) throw new HttpError(400, 'INVALID_DEVICE', '缺少设备标识');
  const fpHash = hashFingerprint(fingerprint, config.fingerprintPepper);
  const row = q.get(
    `SELECT id FROM devices WHERE user_id = ? AND fingerprint_hash = ? AND revoked_at IS NULL`,
    userId,
    fpHash
  );
  if (!row) throw new HttpError(403, 'DEVICE_REVOKED', '设备已被移出，请重新登录');
  return row;
}

/** 会员闸门：只在服务端判断，避免客户端改本地时间绕过。 */
function requireMember(q, userId) {
  const ent = activeEntitlement(q, userId);
  if (!ent.active) {
    throw new HttpError(402, 'ENTITLEMENT_REQUIRED', '云同步为会员功能，开通后可跨设备恢复数据', {
      membership: ent,
    });
  }
  return ent;
}

function normalizeChange(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'INVALID_CHANGE', '变更项格式不正确');
  const kind = String(raw.kind || '');
  if (!KINDS.has(kind)) throw new HttpError(400, 'INVALID_KIND', `不支持的同步类型：${kind || '(空)'}`);
  const key = String(raw.key || '').trim();
  if (!key || key.length > MAX_KEY_LEN) throw new HttpError(400, 'INVALID_KEY', '同步键缺失或过长');
  if (/[\u0000-\u001f]/.test(key)) throw new HttpError(400, 'INVALID_KEY', '同步键含非法字符');

  const deleted = Boolean(raw.deleted);
  let payload = null;
  if (!deleted) {
    payload = raw.payload === undefined ? null : raw.payload;
    const size = Buffer.byteLength(JSON.stringify(payload ?? null), 'utf8');
    if (size > MAX_PAYLOAD_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '单条同步数据过大');
  }
  const baseRev = Number(raw.baseRev);
  return {
    kind,
    key,
    payload,
    deleted,
    baseRev: Number.isFinite(baseRev) && baseRev > 0 ? Math.floor(baseRev) : 0,
  };
}

/** 墓碑物理清理（按时间），随机抽样触发，避免额外定时进程。 */
function maybeCleanupTombstones(q) {
  if (Math.random() > 0.02) return;
  const cutoff = new Date(Date.now() - TOMBSTONE_TTL_DAYS * 86_400_000).toISOString();
  try {
    q.run(`DELETE FROM sync_records WHERE deleted = 1 AND updated_at < ?`, cutoff);
  } catch (err) {
    console.warn('[sync] 墓碑清理失败:', err?.message || err);
  }
}

/**
 * 未收录影片的展示信息。客户端在 payload.meta 里带片名/年份/海报，
 * 落到 media_stubs，便于后续网页端与运营查看；缺字段则跳过，不报错。
 */
function upsertStub(q, userId, payload, now) {
  const meta = payload && typeof payload === 'object' ? payload.meta : null;
  const mediaKey = payload && typeof payload === 'object' ? payload.mediaKey : null;
  if (!meta || typeof meta !== 'object' || !mediaKey) return;
  const title = typeof meta.title === 'string' ? meta.title.slice(0, 200) : null;
  const poster = typeof meta.poster === 'string' ? meta.poster.slice(0, 500) : null;
  const type = typeof meta.type === 'string' ? meta.type.slice(0, 20) : null;
  const year = Number(meta.year);
  q.run(
    `INSERT INTO media_stubs (user_id, media_key, title, year, type, poster_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, media_key) DO UPDATE SET
       title = COALESCE(excluded.title, media_stubs.title),
       year = COALESCE(excluded.year, media_stubs.year),
       type = COALESCE(excluded.type, media_stubs.type),
       poster_url = COALESCE(excluded.poster_url, media_stubs.poster_url),
       updated_at = excluded.updated_at`,
    userId,
    String(mediaKey).slice(0, MAX_KEY_LEN),
    title,
    Number.isFinite(year) && year > 0 ? Math.floor(year) : null,
    type,
    poster,
    now
  );
}

export function registerSyncRoutes({ router, q, limiter }) {
  /**
   * 推送本地变更。
   * 请求：{ device: { fingerprint, platform, name }, changes: [{ kind, key, payload, deleted, baseRev }] }
   * 响应：{ rev, applied: [{kind,key,rev}], rejected: [{kind,key,serverRev}] }
   *
   * rejected 表示服务端已有更新版本（库内非删除态），客户端应先 pull 合并再用新的 baseRev 重推。
   */
  router.post('/api/sync/push', async (ctx) => {
    const { user } = requireSession(q, ctx);
    requireMember(q, user.id);
    const body = await readJson(ctx.req, MAX_BODY_BYTES);
    const device = requireDevice(q, user.id, body.device);
    if (!limiter.hit(`sync:push:${user.id}`, 240, 60_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '同步过于频繁，请稍后再试');
    }

    const rawChanges = Array.isArray(body.changes) ? body.changes : [];
    if (rawChanges.length > MAX_CHANGES_PER_PUSH) {
      throw new HttpError(413, 'TOO_MANY_CHANGES', `单次最多推送 ${MAX_CHANGES_PER_PUSH} 条`);
    }
    const changes = rawChanges.map(normalizeChange);
    const now = nowIso();

    const result = q.tx(() => {
      let rev = q.get(`SELECT rev FROM user_revs WHERE user_id = ?`, user.id)?.rev || 0;
      const applied = [];
      const rejected = [];

      for (const c of changes) {
        const current = q.get(
          `SELECT rev, deleted, payload FROM sync_records WHERE user_id = ? AND kind = ? AND entity_key = ?`,
          user.id,
          c.kind,
          c.key
        );
        // 冲突裁决：服务端 rev 更大 = 服务端这份是后写入的（更新），本地这份是旧的。
        // 一律以服务端为准，并把服务端当前值回给客户端，由客户端直接采用（新的一方覆盖旧的一方）。
        if (current && c.baseRev > 0 && c.baseRev < current.rev) {
          rejected.push({
            kind: c.kind,
            key: c.key,
            serverRev: current.rev,
            deleted: Boolean(current.deleted),
            payload: current.payload ? JSON.parse(current.payload) : null,
          });
          continue;
        }

        rev += 1;
        q.run(
          `INSERT INTO sync_records (user_id, kind, entity_key, payload, deleted, rev, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, kind, entity_key) DO UPDATE SET
             payload = excluded.payload,
             deleted = excluded.deleted,
             rev = excluded.rev,
             updated_at = excluded.updated_at`,
          user.id,
          c.kind,
          c.key,
          c.deleted ? null : JSON.stringify(c.payload ?? null),
          c.deleted ? 1 : 0,
          rev,
          now
        );
        if (!c.deleted) upsertStub(q, user.id, c.payload, now);
        applied.push({ kind: c.kind, key: c.key, rev });
      }

      q.run(
        `INSERT INTO user_revs (user_id, rev) VALUES (?, ?)
         ON CONFLICT(user_id) DO UPDATE SET rev = excluded.rev`,
        user.id,
        rev
      );
      return { rev, applied, rejected };
    });

    q.run(`UPDATE devices SET last_seen_at = ? WHERE id = ?`, now, device.id);
    maybeCleanupTombstones(q);
    sendJson(ctx.res, 200, { ok: true, ...result });
  });

  /**
   * 拉取 since 之后的变更（含墓碑）。
   * 响应：{ rev, nextSince, hasMore, changes:[{kind,key,payload,deleted,rev,updatedAt}] }
   */
  router.get('/api/sync/pull', async (ctx) => {
    const { user } = requireSession(q, ctx);
    requireMember(q, user.id);
    const device = requireDevice(q, user.id, {
      fingerprint: ctx.query.get('fingerprint') || '',
    });
    if (!limiter.hit(`sync:pull:${user.id}`, 240, 60_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '同步过于频繁，请稍后再试');
    }

    const sinceRaw = Number(ctx.query.get('since'));
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    const limitRaw = Number(ctx.query.get('limit'));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 200;

    const rows = q.all(
      `SELECT kind, entity_key AS entityKey, payload, deleted, rev, updated_at AS updatedAt
         FROM sync_records
        WHERE user_id = ? AND rev > ?
        ORDER BY rev ASC
        LIMIT ?`,
      user.id,
      since,
      limit + 1
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const changes = page.map((r) => {
      let payload = null;
      if (!r.deleted && r.payload) {
        try {
          payload = JSON.parse(r.payload);
        } catch {
          payload = null;
        }
      }
      return {
        kind: r.kind,
        key: r.entityKey,
        payload,
        deleted: Boolean(r.deleted),
        rev: r.rev,
        updatedAt: r.updatedAt,
      };
    });
    const userRev = q.get(`SELECT rev FROM user_revs WHERE user_id = ?`, user.id)?.rev || 0;
    const nextSince = changes.length ? changes[changes.length - 1].rev : since;

    q.run(`UPDATE devices SET last_seen_at = ? WHERE id = ?`, nowIso(), device.id);
    sendJson(ctx.res, 200, { ok: true, rev: userRev, nextSince, hasMore, changes });
  });

  /**
   * 云端口径概览：用于首次登录时判断「本机初始化云端」还是「从云端覆盖本机」。
   * 响应：{ rev, records, hasData }
   */
  router.get('/api/sync/status', async (ctx) => {
    const { user } = requireSession(q, ctx);
    requireMember(q, user.id);
    const row = q.get(
      `SELECT COUNT(*) AS c FROM sync_records WHERE user_id = ? AND deleted = 0`,
      user.id
    );
    const rev = q.get(`SELECT rev FROM user_revs WHERE user_id = ?`, user.id)?.rev || 0;
    sendJson(ctx.res, 200, { ok: true, rev, records: row?.c || 0, hasData: (row?.c || 0) > 0 });
  });
}
