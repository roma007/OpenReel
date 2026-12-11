/**
 * 极简 HTTP 层：路由、JSON 解析、CORS、限流、统一错误格式。
 * 不引第三方框架，部署时不需要 node_modules（与服务器上现有 upload 服务同一思路）。
 */

import http from 'node:http';

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (msg, code = 'BAD_REQUEST') => new HttpError(400, code, msg);
export const unauthorized = (msg = '未登录或登录已过期', code = 'UNAUTHORIZED') => new HttpError(401, code, msg);
export const forbidden = (msg = '无权访问', code = 'FORBIDDEN') => new HttpError(403, code, msg);
export const notFound = (msg = '资源不存在', code = 'NOT_FOUND') => new HttpError(404, code, msg);
export const conflict = (msg, code = 'CONFLICT') => new HttpError(409, code, msg);

/** 路由表：支持 /a/:id/b 形式的路径参数。 */
export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const keys = [];
    const regex = new RegExp(
      '^' +
        pattern
          .split('/')
          .map((seg) => {
            if (seg.startsWith(':')) {
              keys.push(seg.slice(1));
              return '([^/]+)';
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('/') +
        '/?$'
    );
    this.routes.push({ method, regex, keys, handler });
  }

  get(p, h) {
    this.add('GET', p, h);
  }
  post(p, h) {
    this.add('POST', p, h);
  }
  delete(p, h) {
    this.add('DELETE', p, h);
  }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(m[i + 1]);
      });
      return { handler: r.handler, params };
    }
    return pathMatched ? { handler: null, params: {} } : null;
  }
}

export function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** 读取 JSON 请求体，限制大小，防止被打爆内存。 */
export function readJson(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, 'BODY_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(badRequest('请求体不是合法 JSON', 'INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const real = req.headers['x-real-ip'];
    if (real) return String(real);
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

/** 内存滑动窗口限流（单进程足够；重启即清零，可接受）。 */
export class RateLimiter {
  constructor() {
    this.map = new Map();
  }

  /** 返回 true 表示放行；false 表示超限。countPerWindow 个请求 / windowMs。 */
  hit(key, countPerWindow, windowMs) {
    const now = Date.now();
    const item = this.map.get(key);
    if (!item || item.resetAt <= now) {
      this.map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (item.count >= countPerWindow) return false;
    item.count += 1;
    return true;
  }

  /** 定期清理，避免 key 无限增长。 */
  sweep() {
    const now = Date.now();
    for (const [k, v] of this.map) if (v.resetAt <= now) this.map.delete(k);
  }
}

export async function startServer({ port, router, onRequest, onError, trustProxy }) {
  const server = http.createServer(async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    try {
      const matched = router.match(req.method, url.pathname);
      if (!matched) throw notFound();
      if (!matched.handler) throw new HttpError(405, 'METHOD_NOT_ALLOWED', '方法不允许');
      const ctx = {
        req,
        res,
        params: matched.params,
        query: url.searchParams,
        ip: clientIp(req, trustProxy),
      };
      if (onRequest) await onRequest(ctx);
      await matched.handler(ctx);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error('[api] 未处理异常:', err);
      if (onError) onError(err, req, res);
      if (!res.headersSent) {
        sendJson(res, status, {
          ok: false,
          error: {
            code: err instanceof HttpError ? err.code : 'INTERNAL_ERROR',
            message: status >= 500 ? '服务内部错误' : err.message,
            ...(err.extra || {}),
          },
        });
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  return server;
}
