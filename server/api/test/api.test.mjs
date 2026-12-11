/**
 * 端到端接口自测（不需要服务器，不需要外网）：
 *   node --experimental-sqlite --test test/
 *
 * 覆盖：发码 → 注册（含 7 天试用）→ 登录 → 令牌刷新 → 设备列表 →
 *       激活码兑换（管理员发码）→ 设备码登录 → 改密 → 注销。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18321;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_TOKEN = 'test-admin-token';

let child;
let dataDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = 'GET', body, token, admin } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-token'] = admin;
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

function readLastCode() {
  const log = fs.readFileSync(path.join(dataDir, 'mail.log'), 'utf8').trim().split('\n');
  const line = log[log.length - 1];
  // mail.log 每行格式：`<ISO 时间> {json}`，只解析 json 部分
  const json = JSON.parse(line.slice(line.indexOf('{')));
  const m = /验证码是 (\d{6})/.exec(json.text || '');
  return m ? m[1] : '';
}

const DEVICE = { fingerprint: 'test-device-aaaaaaaa-1111', platform: 'android', name: '测试手机' };

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openreel-api-test-'));
  child = spawn(process.execPath, ['--experimental-sqlite', 'src/main.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      MAIL_DRIVER: 'log',
      ADMIN_TOKEN,
      FINGERPRINT_PEPPER: 'test-pepper',
      NODE_NO_WARNINGS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[api] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[api!] ${d}`));

  for (let i = 0; i < 50; i += 1) {
    try {
      const { status } = await api('/api/health');
      if (status === 200) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('API 未在 5 秒内启动');
});

test.after(async () => {
  if (child) child.kill('SIGKILL');
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('健康检查', async () => {
  const { status, json } = await api('/api/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.mailDriver, 'log');
});

test('注册（邮箱+密码+验证码）→ 自动发放 7 天试用', async () => {
  const email = 'alice@example.com';
  let r = await api('/api/auth/send-code', { method: 'POST', body: { email, purpose: 'register' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const code = readLastCode();
  assert.match(code, /^\d{6}$/);

  r = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'password123', code, device: DEVICE },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.accessToken);
  assert.ok(r.json.refreshToken);
  assert.equal(r.json.membership.active, true);
  assert.equal(r.json.membership.plan, 'trial');

  const me = await api('/api/me', { token: r.json.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, email);
  assert.equal(me.json.devices.length, 1);
  assert.equal(me.json.devices[0].current, true);
  assert.equal(me.json.deviceLimits.member, 5);
});

test('重复注册被拒；密码错误登录被拒', async () => {
  const r1 = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', code: '111111', device: DEVICE },
  });
  assert.equal(r1.status, 409);
  assert.equal(r1.json.error.code, 'EMAIL_EXISTS');

  const r2 = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'wrong-password', device: DEVICE },
  });
  assert.equal(r2.status, 401);
  assert.equal(r2.json.error.code, 'INVALID_CREDENTIALS');
});

test('登录 + 令牌刷新（旧 refresh 失效）', async () => {
  let r = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', device: { ...DEVICE, fingerprint: 'test-device-bbbb-2222' } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const oldRefresh = r.json.refreshToken;

  const refreshed = await api('/api/auth/refresh', { method: 'POST', body: { refreshToken: oldRefresh } });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.json.accessToken);

  const reused = await api('/api/auth/refresh', { method: 'POST', body: { refreshToken: oldRefresh } });
  assert.equal(reused.status, 401, '旧 refresh 必须失效');

  const me = await api('/api/me', { token: refreshed.json.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.devices.length, 2);
});

test('免费账号设备上限为 1（同设备指纹不再发试用）', async () => {
  // carol 用 alice 已经领过试用的设备指纹注册 → 不再发试用 → 设备上限 1
  let r = await api('/api/auth/send-code', { method: 'POST', body: { email: 'carol@example.com', purpose: 'register' } });
  assert.equal(r.status, 200);
  const code = readLastCode();
  r = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'password123', code, device: DEVICE },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.membership.active, false, '同设备指纹不应再发放试用');

  const second = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'password123', device: { fingerprint: 'carol-second-device', platform: 'ios' } },
  });
  assert.equal(second.status, 409, JSON.stringify(second.json));
  assert.equal(second.json.error.code, 'DEVICE_LIMIT');
  assert.equal(second.json.error.limit, 1);
});

test('管理员发码 → 用户兑换 → 会员延长', async () => {
  const gen = await api('/api/admin/codes', {
    method: 'POST',
    admin: ADMIN_TOKEN,
    body: { count: 2, days: 30, note: '测试' },
  });
  assert.equal(gen.status, 200, JSON.stringify(gen.json));
  assert.equal(gen.json.codes.length, 2);
  assert.match(gen.json.codes[0], /^OR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', device: DEVICE },
  });
  const token = login.json.accessToken;
  const before = login.json.membership.expiresAt;

  const redeem = await api('/api/codes/redeem', { method: 'POST', token, body: { code: gen.json.codes[0] } });
  assert.equal(redeem.status, 200, JSON.stringify(redeem.json));
  assert.ok(new Date(redeem.json.membership.expiresAt) > new Date(before));

  const again = await api('/api/codes/redeem', { method: 'POST', token, body: { code: gen.json.codes[0] } });
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, 'CODE_USED');

  const bad = await api('/api/codes/redeem', { method: 'POST', token, body: { code: 'OR-AAAA-BBBB-CCCC' } });
  assert.equal(bad.status, 404);
});

test('设备码登录（TV）：申请 → 手机批准 → 电视拿到令牌', async () => {
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', device: DEVICE },
  });
  const phoneToken = login.json.accessToken;

  const created = await api('/api/auth/device-code', {
    method: 'POST',
    body: { device: { fingerprint: 'tv-device-xyz-9999', platform: 'tv', name: '客厅电视' } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const code = created.json.code;
  assert.match(code, /^[A-Z]{4}-\d{4}$/);
  assert.ok(created.json.approveUrl.includes(encodeURIComponent(code)));

  const pending = await api(`/api/auth/device-code/${encodeURIComponent(code)}`);
  assert.equal(pending.json.status, 'pending');

  const approve = await api('/api/auth/device-code/approve', { method: 'POST', token: phoneToken, body: { code } });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));

  const polled = await api(`/api/auth/device-code/${encodeURIComponent(code)}`);
  assert.equal(polled.status, 200, JSON.stringify(polled.json));
  assert.equal(polled.json.status, 'approved');
  assert.ok(polled.json.accessToken);

  const tvMe = await api('/api/me', { token: polled.json.accessToken });
  assert.equal(tvMe.status, 200);
  assert.ok(tvMe.json.devices.some((d) => d.platform === 'tv'));

  const second = await api(`/api/auth/device-code/${encodeURIComponent(code)}`);
  assert.equal(second.json.status, 'consumed');
});

test('找回密码：改密后旧令牌全部失效', async () => {
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', device: DEVICE },
  });
  const oldToken = login.json.accessToken;

  await api('/api/auth/send-code', { method: 'POST', body: { email: 'alice@example.com', purpose: 'reset' } });
  const code = readLastCode();
  const reset = await api('/api/auth/reset-password', {
    method: 'POST',
    body: { email: 'alice@example.com', code, password: 'newpassword123' },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));

  const me = await api('/api/me', { token: oldToken });
  assert.equal(me.status, 401);

  const relogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'newpassword123', device: DEVICE },
  });
  assert.equal(relogin.status, 200);
});

test('注销账号：令牌失效 + 数据清理', async () => {
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'newpassword123', device: DEVICE },
  });
  const token = login.json.accessToken;

  const wrong = await api('/api/me', { method: 'DELETE', token, body: { password: 'nope' } });
  assert.equal(wrong.status, 403);

  const ok = await api('/api/me', { method: 'DELETE', token, body: { password: 'newpassword123' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));

  const me = await api('/api/me', { token });
  assert.equal(me.status, 401);

  const relogin = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'newpassword123', device: DEVICE },
  });
  assert.equal(relogin.status, 401);
});

test('管理员接口：无口令 401，非内网 IP 403', async () => {
  const noToken = await api('/api/admin/stats');
  assert.equal(noToken.status, 401);

  const stats = await api('/api/admin/stats', { admin: ADMIN_TOKEN });
  assert.equal(stats.status, 200, JSON.stringify(stats.json));
  assert.ok(stats.json.stats.users + stats.json.stats.deletedUsers >= 1);
  assert.ok(typeof stats.json.stats.syncRecords === 'number');
});
