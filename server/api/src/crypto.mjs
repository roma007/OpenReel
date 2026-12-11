/**
 * 加密与工具函数（只依赖 node:crypto，避免在服务器上安装原生依赖）。
 *
 * 设计取舍：
 * - 令牌（access/refresh）是 32 字节随机串，只把 sha256 存库，泄露数据库也无法直接冒用；
 * - 密码用 scrypt（内存硬），格式 scrypt$N$r$p$salt$hash，便于将来升级参数；
 * - 比较一律用 timingSafeEqual，避免计时侧信道。
 */

import crypto from 'node:crypto';

export const sha256Hex = (input) => crypto.createHash('sha256').update(input).digest('hex');

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export const uuid = () => crypto.randomUUID();

export function nowIso() {
  return new Date().toISOString();
}

export function addMinutes(iso, minutes) {
  return new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
}

export function addDays(iso, days) {
  return new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
}

export function isPast(iso) {
  return !iso || new Date(iso).getTime() <= Date.now();
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltHex, hashHex] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** 把客户端上报的设备指纹变成不可逆短哈希，用于「同设备不重复发试用」判定。 */
export function hashFingerprint(fingerprint, pepper) {
  return sha256Hex(`${pepper}:${String(fingerprint || '')}`).slice(0, 32);
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** 生成 6 位数字验证码（去掉 0/1 不便识别的问题不大，这里保持纯数字）。 */
export function randomCode6() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 I/O/0/1

/** 激活码：OR-XXXX-XXXX-XXXX */
export function randomRedeemCode() {
  const pick = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)]).join('');
  return `OR-${pick()}-${pick()}-${pick()}`;
}

/** TV 设备码：ABCD-1234（人眼可读、遥控器可念） */
export function randomDeviceCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const pick = (set, n) => Array.from({ length: n }, () => set[crypto.randomInt(0, set.length)]).join('');
  return `${pick(letters, 4)}-${pick('23456789', 4)}`;
}

/** 规范化用户输入的激活码/设备码：统一大写、去空格、允许省略横线。 */
export function normalizeCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function formatRedeemCode(normalized) {
  const s = normalizeCode(normalized);
  return `OR-${s.slice(2, 6)}-${s.slice(6, 10)}-${s.slice(10, 14)}`;
}
