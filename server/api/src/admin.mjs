/**
 * 运营后台接口（仅内网 / tailnet 可达）。
 *
 * 双层防护：
 * 1. nginx 对 /api/admin/ 只放行 100.64.0.0/10（Tailscale）与 127.0.0.1；
 * 2. 应用层再校验 X-Admin-Token（未配置 ADMIN_TOKEN 时一律 503）。
 */

import { randomRedeemCode, nowIso, uuid } from './crypto.mjs';
import { config } from './config.mjs';
import { HttpError, badRequest, notFound, readJson, sendJson } from './http.mjs';
import { activeEntitlement, trialUsed } from './auth.mjs';
import { addDays } from './crypto.mjs';

const TAILNET_RE = /^(127\.|::1$|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function requireAdmin(ctx) {
  if (!config.adminToken) throw new HttpError(503, 'ADMIN_DISABLED', '管理接口未启用（未配置 ADMIN_TOKEN）');
  const token = String(ctx.req.headers['x-admin-token'] || '');
  if (!token || token !== config.adminToken) throw new HttpError(401, 'ADMIN_UNAUTHORIZED', '管理口令不正确');
  // 即便 nginx 已经拦过，这里再做一次来源校验，防止配置被改坏后直接暴露
  if (!TAILNET_RE.test(ctx.ip) && ctx.ip !== '::1' && ctx.ip !== '127.0.0.1') {
    throw new HttpError(403, 'ADMIN_FORBIDDEN', '管理接口仅限内网访问');
  }
}

function audit(q, admin, action, target, detail) {
  q.run(
    `INSERT INTO admin_audit (id, admin, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    uuid(), admin, action, target || null, detail ? JSON.stringify(detail) : null, nowIso()
  );
}

export function registerAdminRoutes({ router, q }) {
  /** 批量生成激活码 */
  router.post('/api/admin/codes', async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson(ctx.req);
    const count = Math.min(Math.max(Number(body.count) || 1, 1), 500);
    const days = Math.min(Math.max(Number(body.days) || 30, 1), 3650);
    const note = String(body.note || '').slice(0, 120) || null;
    const created = [];
    q.tx(() => {
      for (let i = 0; i < count; i += 1) {
        const code = randomRedeemCode();
        q.run(
          `INSERT INTO redeem_codes (code, plan, days, created_at, created_by, note) VALUES (?, 'code', ?, ?, 'admin', ?)`,
          code, days, nowIso(), note
        );
        created.push(code);
      }
      audit(q, 'admin', 'codes.generate', null, { count, days, note });
    });
    sendJson(ctx.res, 200, { ok: true, codes: created });
  });

  router.get('/api/admin/codes', async (ctx) => {
    requireAdmin(ctx);
    const limit = Math.min(Number(ctx.query.get('limit')) || 100, 500);
    const status = ctx.query.get('status');
    const where = status === 'used' ? 'used_at IS NOT NULL' : status === 'unused' ? 'used_at IS NULL' : '1=1';
    const rows = q.all(
      `SELECT code, plan, days, created_at AS createdAt, created_by AS createdBy, note,
              used_by AS usedBy, used_at AS usedAt
         FROM redeem_codes WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
      limit
    );
    sendJson(ctx.res, 200, { ok: true, codes: rows });
  });

  router.get('/api/admin/users', async (ctx) => {
    requireAdmin(ctx);
    const qstr = String(ctx.query.get('q') || '').trim().toLowerCase();
    const limit = Math.min(Number(ctx.query.get('limit')) || 50, 200);
    const rows = qstr
      ? q.all(
          `SELECT id, email, status, created_at AS createdAt, deleted_at AS deletedAt
             FROM users WHERE lower(email) LIKE ? ORDER BY created_at DESC LIMIT ?`,
          `%${qstr}%`, limit
        )
      : q.all(
          `SELECT id, email, status, created_at AS createdAt, deleted_at AS deletedAt
             FROM users ORDER BY created_at DESC LIMIT ?`,
          limit
        );
    sendJson(ctx.res, 200, {
      ok: true,
      users: rows.map((u) => ({
        ...u,
        membership: activeEntitlement(q, u.id),
        trialUsed: trialUsed(q, u.id),
        devices: q.get(`SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND revoked_at IS NULL`, u.id).c,
      })),
    });
  });

  /** 手动开通/续期（客服补偿、线下单等） */
  router.post('/api/admin/users/:id/grant', async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson(ctx.req);
    const days = Math.min(Math.max(Number(body.days) || 30, 1), 3650);
    const user = q.get(`SELECT * FROM users WHERE id = ?`, ctx.params.id);
    if (!user) throw notFound('用户不存在');
    const now = nowIso();
    const existing = q.get(
      `SELECT MAX(expires_at) AS expiresAt FROM entitlements WHERE user_id = ? AND expires_at > ?`,
      user.id, now
    );
    const base = existing?.expiresAt || now;
    const expiresAt = addDays(base, days);
    q.run(
      `INSERT INTO entitlements (id, user_id, plan, starts_at, expires_at, source, note, created_at)
       VALUES (?, ?, 'manual', ?, ?, 'admin', ?, ?)`,
      uuid(), user.id, now, expiresAt, String(body.note || '').slice(0, 120) || null, now
    );
    audit(q, 'admin', 'entitlement.grant', user.id, { days, expiresAt });
    sendJson(ctx.res, 200, { ok: true, userId: user.id, expiresAt, membership: activeEntitlement(q, user.id) });
  });

  /** 吊销某用户全部会话（强制下线） */
  router.post('/api/admin/users/:id/logout-all', async (ctx) => {
    requireAdmin(ctx);
    const user = q.get(`SELECT * FROM users WHERE id = ?`, ctx.params.id);
    if (!user) throw notFound('用户不存在');
    const now = nowIso();
    q.run(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`, now, user.id);
    audit(q, 'admin', 'sessions.revoke_all', user.id, null);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.post('/api/admin/devices/:id/revoke', async (ctx) => {
    requireAdmin(ctx);
    const dev = q.get(`SELECT * FROM devices WHERE id = ?`, ctx.params.id);
    if (!dev) throw notFound('设备不存在');
    const now = nowIso();
    q.run(`UPDATE devices SET revoked_at = ? WHERE id = ?`, now, dev.id);
    q.run(`UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`, now, dev.id);
    audit(q, 'admin', 'device.revoke', dev.id, { userId: dev.user_id });
    sendJson(ctx.res, 200, { ok: true });
  });

  router.get('/api/admin/stats', async (ctx) => {
    requireAdmin(ctx);
    const now = nowIso();
    sendJson(ctx.res, 200, {
      ok: true,
      stats: {
        users: q.get(`SELECT COUNT(*) AS c FROM users WHERE status = 'active'`).c,
        deletedUsers: q.get(`SELECT COUNT(*) AS c FROM users WHERE status = 'deleted'`).c,
        activeMembers: q.get(
          `SELECT COUNT(DISTINCT user_id) AS c FROM entitlements WHERE expires_at > ?`, now
        ).c,
        devices: q.get(`SELECT COUNT(*) AS c FROM devices WHERE revoked_at IS NULL`).c,
        syncRecords: q.get(`SELECT COUNT(*) AS c FROM sync_records`).c,
        unusedCodes: q.get(`SELECT COUNT(*) AS c FROM redeem_codes WHERE used_at IS NULL`).c,
      },
    });
  });
}
