/**
 * OpenReel API 入口。
 * 路由：健康检查 / 账号 / 会员 / 云同步 / 运营后台。
 *
 * 启动：node --experimental-sqlite src/main.mjs
 */

import { config } from './config.mjs';
import { openDb, createQueries } from './db.mjs';
import { Router, RateLimiter, sendJson, startServer } from './http.mjs';
import { registerAuthRoutes } from './auth.mjs';
import { registerAdminRoutes } from './admin.mjs';
import { registerSyncRoutes } from './sync.mjs';

const db = openDb(config.dbPath);
const q = createQueries(db);
const limiter = new RateLimiter();
const router = new Router();

const startedAt = Date.now();

router.get('/api/health', async (ctx) => {
  let dbOk = false;
  try {
    dbOk = Boolean(q.get(`SELECT 1 AS ok`)?.ok);
  } catch {}
  sendJson(ctx.res, dbOk ? 200 : 500, {
    ok: dbOk,
    version: config.version,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    mailDriver: config.mailDriver,
    time: new Date().toISOString(),
  });
});

/**
 * TV 设备码授权页：手机扫码后打开，展示设备码与操作指引。
 * 真正的「批准」动作在 App 内完成（设置 → 账号与会员 → 输入电视上的设备码）。
 */
router.get('/authorize', async (ctx) => {
  const code = String(ctx.query.get('code') || '').replace(/[^A-Z0-9-]/gi, '').toUpperCase();
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenReel 电视登录</title>
<style>
 body{margin:0;background:#0b0b0c;color:#eee;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
      display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
 .card{max-width:420px;width:100%;background:#16161a;border:1px solid #2a2a30;border-radius:16px;padding:28px}
 h1{font-size:20px;margin:0 0 8px}
 p{color:#9a9aa2;line-height:1.7;font-size:14px;margin:8px 0}
 .code{font-size:34px;letter-spacing:4px;font-weight:700;text-align:center;margin:20px 0;
       background:#0e0e10;border:1px dashed #3a3a42;border-radius:12px;padding:16px 8px;color:#fff}
 .steps{font-size:13px;color:#8b8b93}
 .btn{display:block;text-align:center;margin-top:20px;padding:12px;border-radius:12px;background:#2b6cf6;color:#fff;
      text-decoration:none;font-size:15px}
</style></head>
<body><div class="card">
  <h1>电视登录 OpenReel</h1>
  <p>请在手机的 OpenReel 中打开：<b>设置 → 账号与会员 → 输入电视登录码</b></p>
  <div class="code">${code || '------'}</div>
  <p class="steps">输入后点「允许登录」，电视会自动完成登录。此码 10 分钟内有效。</p>
  <a class="btn" href="openreel://device-code?code=${encodeURIComponent(code)}">打开 OpenReel</a>
</div></body></html>`;
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(html);
});

registerAuthRoutes({ router, q, limiter });
registerSyncRoutes({ router, q, limiter });
registerAdminRoutes({ router, q });

const sweep = setInterval(() => limiter.sweep(), 5 * 60_000);
sweep.unref?.();

const server = await startServer({
  port: config.port,
  router,
  trustProxy: config.trustProxy,
});

console.log(`[api] OpenReel API 已启动 :${config.port} db=${config.dbPath} mail=${config.mailDriver} v${config.version}`);

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[api] 收到 ${signal}，正在关闭…`);
  clearInterval(sweep);
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => console.error('[api] unhandledRejection:', err));
