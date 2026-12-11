/**
 * 账号 / 会话 / 设备 / 会员资格。
 *
 * 令牌模型（不引 JWT 库）：
 * - access：32 字节随机串，库里只存 sha256，30 分钟过期；
 * - refresh：32 字节随机串，库里只存 sha256，90 天过期，刷新时轮换（旧的立即失效）。
 * 这样「踢设备」只需 revoke session，不用等 token 过期。
 */

import {
  addDays,
  addMinutes,
  hashFingerprint,
  hashPassword,
  isPast,
  nowIso,
  normalizeCode,
  randomCode6,
  randomDeviceCode,
  randomToken,
  sha256Hex,
  uuid,
  verifyPassword,
  safeEqual,
} from './crypto.mjs';
import { config } from './config.mjs';
import {
  HttpError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  readJson,
  sendJson,
  unauthorized,
} from './http.mjs';
import { sendVerificationCode } from './mail.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PLATFORMS = new Set(['desktop', 'ios', 'android', 'tv', 'web', 'unknown']);
const BROWSER_UA_RE = /(curl|wget|python|httpie)/i;

function normalizeEmail(input) {
  const email = String(input || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw badRequest('邮箱格式不正确', 'INVALID_EMAIL');
  return email;
}

function checkPassword(input) {
  const password = String(input || '');
  if (password.length < 8) throw badRequest('密码至少 8 位', 'WEAK_PASSWORD');
  if (password.length > 128) throw badRequest('密码过长', 'WEAK_PASSWORD');
  return password;
}

function readDevice(input) {
  const d = input && typeof input === 'object' ? input : {};
  const fingerprint = String(d.fingerprint || '').trim();
  if (fingerprint.length < 8) throw badRequest('缺少设备标识', 'INVALID_DEVICE');
  const platform = PLATFORMS.has(d.platform) ? d.platform : 'unknown';
  const name = String(d.name || '').slice(0, 64);
  return { fingerprint, platform, name };
}

export function activeEntitlement(q, userId) {
  const row = q.get(
    `SELECT plan, expires_at AS expiresAt, starts_at AS startsAt
       FROM entitlements
      WHERE user_id = ? AND expires_at > ?
      ORDER BY expires_at DESC LIMIT 1`,
    userId,
    nowIso()
  );
  return row ? { active: true, ...row } : { active: false, plan: null, expiresAt: null, startsAt: null };
}

export function trialUsed(q, userId) {
  return Boolean(q.get(`SELECT 1 AS x FROM entitlements WHERE user_id = ? AND plan = 'trial' LIMIT 1`, userId));
}

function createEntitlement(q, userId, plan, days, source, note) {
  const start = nowIso();
  // 续费叠加：从「现有到期时间」与「现在」的较大者开始加，避免提前续费吃亏
  const existing = q.get(
    `SELECT MAX(expires_at) AS expiresAt FROM entitlements WHERE user_id = ? AND expires_at > ?`,
    userId,
    start
  );
  const base = existing?.expiresAt && !isPast(existing.expiresAt) ? existing.expiresAt : start;
  const expiresAt = addDays(base, days);
  q.run(
    `INSERT INTO entitlements (id, user_id, plan, starts_at, expires_at, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    uuid(),
    userId,
    plan,
    start,
    expiresAt,
    source || null,
    note || null,
    start
  );
  return expiresAt;
}

function countActiveDevices(q, userId) {
  return q.get(`SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND revoked_at IS NULL`, userId).c;
}

/**
 * 找/建设备并做设备数上限校验。
 * 设备数上限 = 会员 5 台 / 未开通（含试用到期）1 台。
 */
function ensureDevice(q, user, device) {
  const fpHash = hashFingerprint(device.fingerprint, config.fingerprintPepper);
  const existing = q.get(`SELECT * FROM devices WHERE user_id = ? AND fingerprint_hash = ?`, user.id, fpHash);
  if (existing) {
    q.run(`UPDATE devices SET last_seen_at = ?, revoked_at = NULL, platform = ?, name = ? WHERE id = ?`,
      nowIso(), device.platform, device.name || existing.name, existing.id);
    return { id: existing.id, fingerprintHash: fpHash, created: false };
  }
  const ent = activeEntitlement(q, user.id);
  const limit = ent.active ? config.deviceLimitMember : config.deviceLimitFree;
  const used = countActiveDevices(q, user.id);
  if (used >= limit) {
    throw new HttpError(409, 'DEVICE_LIMIT', `设备数已达上限（${limit} 台）`, { limit, used });
  }
  const id = uuid();
  q.run(
    `INSERT INTO devices (id, user_id, fingerprint_hash, platform, name, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, user.id, fpHash, device.platform, device.name || null, nowIso(), nowIso()
  );
  return { id, fingerprintHash: fpHash, created: true };
}

function issueSession(q, user, deviceId) {
  const now = nowIso();
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const id = uuid();
  q.run(
    `INSERT INTO sessions (id, user_id, device_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    user.id,
    deviceId,
    sha256Hex(accessToken),
    addMinutes(now, config.accessTtlMin),
    sha256Hex(refreshToken),
    addDays(now, config.refreshTtlDays),
    now,
    now
  );
  return {
    sessionId: id,
    accessToken,
    refreshToken,
    expiresIn: config.accessTtlMin * 60,
    refreshExpiresIn: config.refreshTtlDays * 86_400,
  };
}

function findSessionByAccess(q, token) {
  if (!token) return null;
  const row = q.get(
    `SELECT * FROM sessions WHERE access_hash = ? AND revoked_at IS NULL AND access_expires_at > ?`,
    sha256Hex(token),
    nowIso()
  );
  return row || null;
}

function bearerToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h));
  return m ? m[1].trim() : '';
}

export function requireSession(q, ctx) {
  const token = bearerToken(ctx.req);
  if (!token) throw unauthorized();
  const session = findSessionByAccess(q, token);
  if (!session) throw unauthorized();
  const user = q.get(`SELECT * FROM users WHERE id = ?`, session.user_id);
  if (!user || user.status !== 'active') throw unauthorized('账号不可用', 'ACCOUNT_DISABLED');
  // 低频更新 last_used_at，避免每请求一次写盘
  if (!session.last_used_at || Date.now() - new Date(session.last_used_at).getTime() > 5 * 60_000) {
    q.run(`UPDATE sessions SET last_used_at = ? WHERE id = ?`, nowIso(), session.id);
    if (session.device_id) q.run(`UPDATE devices SET last_seen_at = ? WHERE id = ?`, nowIso(), session.device_id);
  }
  return { session, user };
}

function consumeCode(q, email, purpose, codeInput) {
  const code = String(codeInput || '').trim();
  if (!/^\d{6}$/.test(code)) throw badRequest('验证码应为 6 位数字', 'INVALID_CODE');
  const row = q.get(
    `SELECT * FROM email_codes
      WHERE email = ? AND purpose = ? AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    email,
    purpose
  );
  if (!row) throw badRequest('验证码已失效，请重新获取', 'CODE_EXPIRED');
  if (isPast(row.expires_at)) throw badRequest('验证码已过期，请重新获取', 'CODE_EXPIRED');
  if (row.attempts >= 5) throw badRequest('尝试次数过多，请重新获取', 'CODE_LOCKED');
  q.run(`UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?`, row.id);
  const expected = sha256Hex(`${code}:${email}:${purpose}:${config.fingerprintPepper}`);
  if (!safeEqual(expected, row.code_hash)) throw badRequest('验证码不正确', 'INVALID_CODE');
  q.run(`UPDATE email_codes SET consumed_at = ? WHERE id = ?`, nowIso(), row.id);
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    emailVerified: Boolean(user.email_verified),
    createdAt: user.created_at,
  };
}

function membershipPayload(q, userId) {
  const ent = activeEntitlement(q, userId);
  return {
    active: ent.active,
    plan: ent.plan,
    expiresAt: ent.expiresAt,
    trialUsed: trialUsed(q, userId),
  };
}

export function registerAuthRoutes({ router, q, limiter }) {
  /** 发验证码（注册 / 找回密码）。无论邮箱是否已注册都返回 200，避免账号枚举。 */
  router.post('/api/auth/send-code', async (ctx) => {
    const body = await readJson(ctx.req);
    const email = normalizeEmail(body.email);
    const purpose = body.purpose === 'reset' ? 'reset' : 'register';
    if (!limiter.hit(`ip:send-code:${ctx.ip}`, 20, 3600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '请求过于频繁，请稍后再试');
    }
    const last = q.get(
      `SELECT created_at AS createdAt FROM email_codes WHERE email = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1`,
      email,
      purpose
    );
    if (last && Date.now() - new Date(last.createdAt).getTime() < config.emailCodeResendSec * 1000) {
      throw new HttpError(429, 'CODE_TOO_SOON', `请 ${config.emailCodeResendSec} 秒后再试`, {
        retryAfter: Math.ceil((config.emailCodeResendSec * 1000 - (Date.now() - new Date(last.createdAt).getTime())) / 1000),
      });
    }

    const exists = Boolean(q.get(`SELECT 1 AS x FROM users WHERE email = ? AND status = 'active'`, email));
    if (purpose === 'register' && exists) {
      // 已注册：不提示已存在（避免枚举），但也不投递验证码
      return sendJson(ctx.res, 200, { ok: true });
    }
    if (purpose === 'reset' && !exists) {
      return sendJson(ctx.res, 200, { ok: true });
    }

    const code = randomCode6();
    q.run(
      `INSERT INTO email_codes (id, email, purpose, code_hash, ip, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      uuid(),
      email,
      purpose,
      sha256Hex(`${code}:${email}:${purpose}:${config.fingerprintPepper}`),
      ctx.ip,
      nowIso(),
      addMinutes(nowIso(), config.emailCodeTtlMin)
    );

    try {
      await sendVerificationCode(email, code, purpose);
    } catch (err) {
      console.error('[auth] 发信失败:', err.message);
      throw new HttpError(502, 'MAIL_FAILED', '验证码发送失败，请稍后重试');
    }
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify({ ok: true, retryAfter: config.emailCodeResendSec }));
  });

  /** 注册：邮箱 + 密码 + 验证码；成功后直接发令牌，并尝试发放 7 天试用。 */
  router.post('/api/auth/register', async (ctx) => {
    const body = await readJson(ctx.req);
    const email = normalizeEmail(body.email);
    const password = checkPassword(body.password);
    const device = readDevice(body.device);
    if (!limiter.hit(`ip:register:${ctx.ip}`, 5, 3600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '注册过于频繁，请稍后再试');
    }
    const exists = q.get(`SELECT id FROM users WHERE email = ?`, email);
    if (exists) throw conflict('该邮箱已注册', 'EMAIL_EXISTS');
    consumeCode(q, email, 'register', body.code);

    const now = nowIso();
    const user = {
      id: uuid(),
      email,
      password_hash: hashPassword(password),
      email_verified: 1,
      status: 'active',
      created_at: now,
      updated_at: now,
    };
    q.run(
      `INSERT INTO users (id, email, password_hash, email_verified, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      user.id, user.email, user.password_hash, 1, 'active', now, now
    );

    // 试用防滥用：同设备指纹 30 天内只发一次
    const fpHash = hashFingerprint(device.fingerprint, config.fingerprintPepper);
    const granted = q.get(`SELECT created_at AS createdAt FROM trial_grants WHERE fingerprint_hash = ?`, fpHash);
    const grantedRecently =
      granted && Date.now() - new Date(granted.createdAt).getTime() < config.trialDeviceWindowDays * 86_400_000;
    if (!grantedRecently) {
      const expiresAt = createEntitlement(q, user.id, 'trial', config.trialDays, 'signup', '新用户试用');
      q.run(
        `INSERT OR REPLACE INTO trial_grants (fingerprint_hash, user_id, created_at) VALUES (?, ?, ?)`,
        fpHash, user.id, now
      );
      console.log(`[auth] 发放试用 user=${user.id} until=${expiresAt}`);
    }

    const dev = ensureDevice(q, user, device);
    const tokens = issueSession(q, user, dev.id);
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify({
      ok: true,
      user: publicUser(user),
      membership: membershipPayload(q, user.id),
      ...tokens,
    }));
  });

  /** 登录：邮箱 + 密码 + 设备信息。 */
  router.post('/api/auth/login', async (ctx) => {
    const body = await readJson(ctx.req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const device = readDevice(body.device);
    if (!limiter.hit(`ip:login:${ctx.ip}`, 30, 600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '尝试过于频繁，请稍后再试');
    }
    const user = q.get(`SELECT * FROM users WHERE email = ?`, email);
    if (!user || user.status !== 'active' || !verifyPassword(password, user.password_hash)) {
      // 统一提示，避免区分「邮箱不存在」与「密码错」
      throw new HttpError(401, 'INVALID_CREDENTIALS', '邮箱或密码不正确');
    }
    if (!limiter.hit(`user:login:${user.id}`, 10, 600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '尝试过于频繁，请稍后再试');
    }
    const dev = ensureDevice(q, user, device);
    const tokens = issueSession(q, user, dev.id);
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify({
      ok: true,
      user: publicUser(user),
      membership: membershipPayload(q, user.id),
      ...tokens,
    }));
  });

  /** 刷新令牌：轮换 refresh，旧 refresh 立即作废。 */
  router.post('/api/auth/refresh', async (ctx) => {
    const body = await readJson(ctx.req);
    const refresh = String(body.refreshToken || '');
    if (!refresh) throw badRequest('缺少 refreshToken', 'INVALID_TOKEN');
    const session = q.get(
      `SELECT * FROM sessions WHERE refresh_hash = ? AND revoked_at IS NULL AND refresh_expires_at > ?`,
      sha256Hex(refresh),
      nowIso()
    );
    if (!session) throw unauthorized('登录已过期，请重新登录', 'TOKEN_EXPIRED');
    const user = q.get(`SELECT * FROM users WHERE id = ?`, session.user_id);
    if (!user || user.status !== 'active') throw unauthorized('账号不可用', 'ACCOUNT_DISABLED');

    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const now = nowIso();
    q.run(
      `UPDATE sessions SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, refresh_expires_at = ?, last_used_at = ?
        WHERE id = ?`,
      sha256Hex(accessToken),
      addMinutes(now, config.accessTtlMin),
      sha256Hex(refreshToken),
      addDays(now, config.refreshTtlDays),
      now,
      session.id
    );
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify({
      ok: true,
      accessToken,
      refreshToken,
      expiresIn: config.accessTtlMin * 60,
      refreshExpiresIn: config.refreshTtlDays * 86_400,
    }));
  });

  router.post('/api/auth/logout', async (ctx) => {
    const { session } = requireSession(q, ctx);
    q.run(`UPDATE sessions SET revoked_at = ? WHERE id = ?`, nowIso(), session.id);
    ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
    ctx.res.end(JSON.stringify({ ok: true }));
  });

  /** 找回密码：验证码 + 新密码；成功后吊销该用户全部会话。 */
  router.post('/api/auth/reset-password', async (ctx) => {
    const body = await readJson(ctx.req);
    const email = normalizeEmail(body.email);
    const password = checkPassword(body.password);
    if (!limiter.hit(`ip:reset:${ctx.ip}`, 10, 3600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试');
    }
    consumeCode(q, email, 'reset', body.code);
    const user = q.get(`SELECT * FROM users WHERE email = ? AND status = 'active'`, email);
    if (!user) throw notFound('账号不存在', 'USER_NOT_FOUND');
    q.run(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`, hashPassword(password), nowIso(), user.id);
    q.run(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`, nowIso(), user.id);
    ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
    ctx.res.end(JSON.stringify({ ok: true }));
  });

  // ==== TV / 桌面「设备码」登录 ====

  /** 电视侧：申请一个设备码（不需要登录）。 */
  router.post('/api/auth/device-code', async (ctx) => {
    const body = await readJson(ctx.req);
    const device = readDevice(body.device);
    if (!limiter.hit(`ip:device-code:${ctx.ip}`, 20, 3600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '请求过于频繁');
    }
    const code = randomDeviceCode();
    q.run(
      `INSERT INTO device_codes (code, fingerprint_hash, platform, name, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      code.replace('-', ''),
      hashFingerprint(device.fingerprint, config.fingerprintPepper),
      device.platform,
      device.name || null,
      nowIso(),
      new Date(Date.now() + config.deviceCodeTtlSec * 1000).toISOString()
    );
    ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify({
      ok: true,
      code,
      expiresIn: config.deviceCodeTtlSec,
      interval: 3,
      approveUrl: `https://openreel.openapp.asia/authorize?code=${encodeURIComponent(code)}`,
    }));
  });

  /** 手机/桌面侧：已登录用户批准设备码。 */
  router.post('/api/auth/device-code/approve', async (ctx) => {
    const { user } = requireSession(q, ctx);
    const body = await readJson(ctx.req);
    const code = normalizeCode(body.code);
    const row = q.get(`SELECT * FROM device_codes WHERE code = ?`, code);
    if (!row) throw notFound('设备码不存在', 'CODE_NOT_FOUND');
    if (row.status !== 'pending') throw conflict('设备码已被使用或已失效', 'CODE_USED');
    if (isPast(row.expires_at)) throw badRequest('设备码已过期', 'CODE_EXPIRED');
    q.run(
      `UPDATE device_codes SET status = 'approved', user_id = ?, approved_at = ? WHERE code = ?`,
      user.id, nowIso(), code
    );
    ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
    ctx.res.end(JSON.stringify({ ok: true }));
  });

  /** 电视侧：轮询设备码状态；批准后返回一次令牌并作废设备码。 */
  router.get('/api/auth/device-code/:code', async (ctx) => {
    const code = normalizeCode(ctx.params.code);
    const row = q.get(`SELECT * FROM device_codes WHERE code = ?`, code);
    if (!row) throw notFound('设备码不存在', 'CODE_NOT_FOUND');
    if (row.status === 'consumed') return sendJson(ctx.res, 200, { ok: true, status: 'consumed' });
    if (row.status === 'pending' && isPast(row.expires_at)) {
      q.run(`UPDATE device_codes SET status = 'expired' WHERE code = ?`, code);
      return sendJson(ctx.res, 200, { ok: true, status: 'expired' });
    }
    if (row.status !== 'approved') return sendJson(ctx.res, 200, { ok: true, status: 'pending' });

    const user = q.get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, row.user_id);
    if (!user) throw unauthorized('账号不可用', 'ACCOUNT_DISABLED');
    const dev = ensureDevice(q, user, {
      fingerprint: `tvcode:${row.fingerprint_hash}`,
      platform: row.platform || 'tv',
      name: row.name || 'TV',
    });
    const tokens = issueSession(q, user, dev.id);
    q.run(`UPDATE device_codes SET status = 'consumed', consumed_at = ? WHERE code = ?`, nowIso(), code);
    sendJson(ctx.res, 200, {
      ok: true,
      status: 'approved',
      user: publicUser(user),
      membership: membershipPayload(q, user.id),
      ...tokens,
    });
  });

  // ==== 账号信息 / 设备管理 / 兑换 ====

  router.get('/api/me', async (ctx) => {
    const { user, session } = requireSession(q, ctx);
    const devices = q.all(
      `SELECT id, platform, name, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt
         FROM devices WHERE user_id = ? ORDER BY created_at DESC`,
      user.id
    ).map((d) => ({ ...d, current: d.id === session.device_id, revoked: Boolean(d.revokedAt) }));
    sendJson(ctx.res, 200, {
      ok: true,
      user: publicUser(user),
      membership: membershipPayload(q, user.id),
      devices,
      deviceLimits: {
        member: config.deviceLimitMember,
        free: config.deviceLimitFree,
      },
      serverTime: nowIso(),
    });
  });

  /** 注销账号：校验密码 → 吊销全部会话/设备 → 删除同步数据 → 匿名化邮箱。 */
  router.delete('/api/me', async (ctx) => {
    const { user } = requireSession(q, ctx);
    const body = await readJson(ctx.req);
    if (!verifyPassword(String(body.password || ''), user.password_hash)) {
      throw new HttpError(403, 'INVALID_PASSWORD', '密码不正确');
    }
    const now = nowIso();
    q.run(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`, now, user.id);
    q.run(`UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`, now, user.id);
    q.run(`DELETE FROM sync_records WHERE user_id = ?`, user.id);
    q.run(`DELETE FROM media_stubs WHERE user_id = ?`, user.id);
    q.run(`DELETE FROM user_revs WHERE user_id = ?`, user.id);
    q.run(
      `UPDATE users SET status = 'deleted', email = ?, password_hash = '', deleted_at = ?, updated_at = ?
        WHERE id = ?`,
      `deleted-${user.id}@invalid.local`,
      now,
      now,
      user.id
    );
    q.run(
      `INSERT INTO admin_audit (id, admin, action, target, detail, created_at) VALUES (?, 'self', 'account.delete', ?, NULL, ?)`,
      uuid(), user.id, now
    );
    sendJson(ctx.res, 200, { ok: true });
  });

  router.get('/api/devices', async (ctx) => {
    const { user, session } = requireSession(q, ctx);
    const devices = q.all(
      `SELECT id, platform, name, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt
         FROM devices WHERE user_id = ? ORDER BY created_at DESC`,
      user.id
    );
    sendJson(ctx.res, 200, {
      ok: true,
      devices: devices.map((d) => ({ ...d, current: d.id === session.device_id, revoked: Boolean(d.revokedAt) })),
      limits: { member: config.deviceLimitMember, free: config.deviceLimitFree },
    });
  });

  router.delete('/api/devices/:id', async (ctx) => {
    const { user, session } = requireSession(q, ctx);
    const id = String(ctx.params.id || '');
    const dev = q.get(`SELECT * FROM devices WHERE id = ? AND user_id = ?`, id, user.id);
    if (!dev) throw notFound('设备不存在');
    q.run(`UPDATE devices SET revoked_at = ? WHERE id = ?`, nowIso(), id);
    q.run(`UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`, nowIso(), id);
    sendJson(ctx.res, 200, { ok: true, self: id === session.device_id });
  });

  /** 兑换激活码：一次有效，天数由码决定。 */
  router.post('/api/codes/redeem', async (ctx) => {
    const { user } = requireSession(q, ctx);
    const body = await readJson(ctx.req);
    const normalized = normalizeCode(body.code);
    if (normalized.length < 10) throw badRequest('激活码格式不正确', 'INVALID_CODE_FORMAT');
    const code = `OR-${normalized.slice(2, 6)}-${normalized.slice(6, 10)}-${normalized.slice(10, 14)}`;
    if (!limiter.hit(`user:redeem:${user.id}`, 10, 3600_000)) {
      throw new HttpError(429, 'RATE_LIMITED', '尝试过于频繁，请稍后再试');
    }
    const row = q.get(`SELECT * FROM redeem_codes WHERE code = ?`, code);
    if (!row) throw notFound('激活码不存在', 'CODE_NOT_FOUND');
    if (row.used_at) throw conflict('激活码已被使用', 'CODE_USED');
    const now = nowIso();
    const result = q.tx(() => {
      const updated = q.run(
        `UPDATE redeem_codes SET used_by = ?, used_at = ? WHERE code = ? AND used_at IS NULL`,
        user.id, now, code
      );
      if (updated.changes !== 1) throw conflict('激活码已被使用', 'CODE_USED');
      return createEntitlement(q, user.id, row.plan || 'code', row.days, `code:${code}`, row.note);
    });
    sendJson(ctx.res, 200, { ok: true, membership: membershipPayload(q, user.id), expiresAt: result });
  });
}

export { publicUser, membershipPayload, normalizeEmail, checkPassword, readDevice, issueSession, ensureDevice };
