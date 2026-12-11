/**
 * 账号 API 客户端（三端共用）。
 *
 * 设计要点：
 * - 只用全局 fetch：服务端 `/api/*` 已带 `Access-Control-Allow-Origin: *`，
 *   桌面 webview 直接请求即可，不需要 Tauri HTTP 插件（少一个跨端差异点）。
 * - 令牌自动续期：access 过期前 60 秒主动 refresh；遇到 401 再兜底 refresh 一次。
 * - 并发安全：同一时刻只跑一个 refresh，其余请求等它完成（避免 refresh 轮换被并发打断）。
 * - 令牌只进 SessionStore（系统安全存储），日志与错误里绝不出现令牌原文。
 */

import {
  CloudApiError,
  CloudAuthRequiredError,
  type CloudDevice,
  type CloudDeviceLimits,
  type CloudFetch,
  type CloudMembership,
  type CloudResponse,
  type CloudUser,
  type DeviceCodeChallenge,
  type DeviceCodeStatus,
  type LoginResult,
  type MeResult,
  type StoredSession,
} from './types';
import { DeviceIdentity, SessionStore } from './session';

const DEFAULT_BASE_URL = 'https://openreel.openapp.asia/api';
const DEFAULT_TIMEOUT_MS = 20_000;
const REFRESH_AHEAD_MS = 60_000;

/** 默认 fetch 实现：统一超时 + 统一错误码（各端都可替换，测试里注入假实现）。 */
export const defaultCloudFetch: CloudFetch = async (url, init) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: any = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { ok: false, error: { code: 'BAD_RESPONSE', message: '服务返回内容异常' } };
      }
    }
    return { status: res.status, json };
  } catch (err) {
    const e = err as Error;
    if (e?.name === 'AbortError') {
      throw new CloudApiError(0, 'TIMEOUT', '请求超时，请稍后重试');
    }
    throw new CloudApiError(0, 'NETWORK', '网络连接失败，请检查网络后重试');
  } finally {
    clearTimeout(timeout);
  }
};

export interface AccountClientOptions {
  /** 默认 https://openreel.openapp.asia/api （不含结尾斜杠） */
  baseUrl?: string;
  sessionStore: SessionStore;
  deviceIdentity: DeviceIdentity;
  fetchImpl?: CloudFetch;
  /** refresh token 有效期兜底（服务端未返回 refreshExpiresIn 时使用） */
  refreshTtlDays?: number;
  /** 会话变化通知（登录成功 / 续期 / 登出 / 过期），供各端刷新 UI 或清理缓存 */
  onSessionChanged?: (session: StoredSession | null) => void;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  /** 需要登录：自动带 Authorization，并在过期时续期 */
  auth?: boolean;
}

export class AccountClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: CloudFetch;
  private readonly sessionStore: SessionStore;
  private readonly deviceIdentity: DeviceIdentity;
  private readonly refreshTtlDays: number;
  private readonly onSessionChanged?: (session: StoredSession | null) => void;

  private session: StoredSession | null = null;
  private loaded = false;
  private refreshInFlight: Promise<StoredSession | null> | null = null;

  constructor(options: AccountClientOptions) {
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || defaultCloudFetch;
    this.sessionStore = options.sessionStore;
    this.deviceIdentity = options.deviceIdentity;
    this.refreshTtlDays = options.refreshTtlDays ?? 90;
    this.onSessionChanged = options.onSessionChanged;
  }

  /** 当前会话（内存缓存，首次调用会从安全存储加载） */
  async getSession(): Promise<StoredSession | null> {
    if (!this.loaded) {
      this.session = await this.sessionStore.load();
      this.loaded = true;
    }
    return this.session;
  }

  /**
   * 带鉴权的通用请求：同步引擎复用这里的续期与 401 重试逻辑。
   * path 以 `/` 开头、不含 `/api` 前缀（与内部 request 一致）。
   */
  async authedRequest<T = any>(
    path: string,
    options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {}
  ): Promise<T> {
    return this.request(path, { ...options, auth: true }) as Promise<T>;
  }

  /** 本机设备信息（同步接口需要带 fingerprint 供服务端校验设备未被踢出）。 */
  async deviceInfo() {
    return this.deviceIdentity.get();
  }

  /** App 启动时调用：有会话则校验/续期并拉一次 /api/me。未登录返回 null（不报错）。 */
  async bootstrap(): Promise<MeResult | null> {
    const session = await this.getSession();
    if (!session) return null;
    try {
      return await this.me();
    } catch (err) {
      if (err instanceof CloudAuthRequiredError) return null;
      throw err;
    }
  }

  // ==================== 账号 ====================

  async sendCode(email: string, purpose: 'register' | 'reset'): Promise<void> {
    await this.request('/auth/send-code', { method: 'POST', body: { email, purpose } });
  }

  async register(email: string, password: string, code: string): Promise<LoginResult> {
    const device = await this.deviceIdentity.get();
    const res = await this.request('/auth/register', {
      method: 'POST',
      body: { email, password, code, device },
    });
    return this.adoptSession(res);
  }

  async login(email: string, password: string): Promise<LoginResult> {
    const device = await this.deviceIdentity.get();
    const res = await this.request('/auth/login', {
      method: 'POST',
      body: { email, password, device },
    });
    return this.adoptSession(res);
  }

  async logout(): Promise<void> {
    const session = await this.getSession();
    if (session) {
      try {
        await this.request('/auth/logout', { method: 'POST', auth: true, body: {} });
      } catch {
        // 服务端不可达也要能退出本地登录态
      }
    }
    await this.dropSession();
  }

  async resetPassword(email: string, code: string, password: string): Promise<void> {
    await this.request('/auth/reset-password', { method: 'POST', body: { email, code, password } });
    // 服务端会吊销全部会话，本地也立即清掉
    await this.dropSession();
  }

  async me(): Promise<MeResult> {
    const res = await this.request('/me', { auth: true });
    return {
      user: res.user as CloudUser,
      membership: res.membership as CloudMembership,
      devices: (res.devices || []) as CloudDevice[],
      deviceLimits: (res.deviceLimits || { member: 5, free: 1 }) as CloudDeviceLimits,
      serverTime: res.serverTime,
    };
  }

  async deleteAccount(password: string): Promise<void> {
    await this.request('/me', { method: 'DELETE', auth: true, body: { password } });
    await this.dropSession();
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    const res = await this.request(`/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      auth: true,
    });
    // 下线的是当前设备时，本地会话立即作废
    if (res?.self) await this.dropSession();
    return Boolean(res?.self);
  }

  async redeem(code: string): Promise<CloudMembership> {
    const res = await this.request('/codes/redeem', { method: 'POST', auth: true, body: { code } });
    return res.membership as CloudMembership;
  }

  // ==================== TV 设备码 ====================

  async createDeviceCode(): Promise<DeviceCodeChallenge> {
    const device = await this.deviceIdentity.get();
    const res = await this.request('/auth/device-code', {
      method: 'POST',
      body: { device },
    });
    return {
      code: res.code,
      expiresIn: res.expiresIn,
      interval: res.interval || 3,
      approveUrl: res.approveUrl,
    };
  }

  async getDeviceCodeStatus(
    code: string
  ): Promise<{ status: DeviceCodeStatus; result?: LoginResult }> {
    const res = await this.request(`/auth/device-code/${encodeURIComponent(code)}`, { method: 'GET' });
    if (res.status === 'approved' && res.accessToken) {
      const result = await this.adoptSession(res);
      return { status: 'approved', result };
    }
    return { status: (res.status || 'pending') as DeviceCodeStatus };
  }

  async approveDeviceCode(code: string): Promise<void> {
    await this.request('/auth/device-code/approve', { method: 'POST', auth: true, body: { code } });
  }

  // ==================== 内部：请求 / 会话 ====================

  private async request(path: string, options: RequestOptions = {}): Promise<any> {
    const { method = 'GET', body, auth = false } = options;

    if (auth) {
      const session = await this.ensureFreshSession();
      if (!session) throw new CloudAuthRequiredError();
    }

    try {
      return await this.send(path, method, body, auth);
    } catch (err) {
      // access 过期或服务端已吊销：尝试续期一次后重试
      if (auth && err instanceof CloudApiError && err.status === 401) {
        const refreshed = await this.refreshSession(true);
        if (!refreshed) {
          await this.dropSession();
          throw new CloudAuthRequiredError();
        }
        return this.send(path, method, body, true);
      }
      throw err;
    }
  }

  private async send(path: string, method: string, body: unknown, withAuth: boolean): Promise<any> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (withAuth) {
      const session = this.session;
      if (!session) throw new CloudAuthRequiredError();
      headers.Authorization = `Bearer ${session.accessToken}`;
    }

    const res: CloudResponse = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (res.status >= 200 && res.status < 300) {
      return res.json || {};
    }

    const err = res.json?.error || {};
    const extra = { ...err };
    delete extra.code;
    delete extra.message;
    throw new CloudApiError(res.status, err.code || 'UNKNOWN', err.message || '请求失败', extra);
  }

  /** 到期前主动续期；续期失败按未登录处理。 */
  private async ensureFreshSession(): Promise<StoredSession | null> {
    const session = await this.getSession();
    if (!session) return null;
    if (session.accessExpiresAt - Date.now() > REFRESH_AHEAD_MS) return session;
    return this.refreshSession(false);
  }

  /**
   * 续期（并发去重）。
   * force=true 表示服务端刚返回 401，不看本地过期时间；force=false 表示临期预刷新，
   * 此时若另一个调用已完成续期（令牌已变），直接复用结果。
   */
  private async refreshSession(force: boolean): Promise<StoredSession | null> {
    if (this.refreshInFlight) return this.refreshInFlight;

    const current = this.session;
    if (!current) return null;
    if (!force && current.accessExpiresAt - Date.now() > REFRESH_AHEAD_MS) return current;

    this.refreshInFlight = (async () => {
      try {
        const res = await this.send('/auth/refresh', 'POST', { refreshToken: current.refreshToken }, false);
        const now = Date.now();
        const next: StoredSession = {
          ...current,
          accessToken: res.accessToken,
          refreshToken: res.refreshToken,
          accessExpiresAt: now + Number(res.expiresIn || 1800) * 1000,
          refreshExpiresAt:
            now +
            Number(res.refreshExpiresIn || this.refreshTtlDays * 86_400) * 1000,
        };
        this.session = next;
        await this.sessionStore.save(next);
        this.onSessionChanged?.(next);
        return next;
      } catch (err) {
        // refresh 失效（过期/被吊销）→ 清本地会话；网络故障则保留，等下次重试
        if (err instanceof CloudApiError && err.status === 401) {
          await this.dropSession();
        }
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  private async adoptSession(res: any): Promise<LoginResult> {
    const now = Date.now();
    const session: StoredSession = {
      userId: res.user?.id || '',
      email: res.user?.email || '',
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      accessExpiresAt: now + Number(res.expiresIn || 1800) * 1000,
      refreshExpiresAt: now + Number(res.refreshExpiresIn || this.refreshTtlDays * 86_400) * 1000,
    };
    this.session = session;
    this.loaded = true;
    await this.sessionStore.save(session);
    this.onSessionChanged?.(session);
    return {
      user: res.user as CloudUser,
      membership: res.membership as CloudMembership,
      session,
    };
  }

  private async dropSession(): Promise<void> {
    this.session = null;
    this.loaded = true;
    await this.sessionStore.clear();
    this.onSessionChanged?.(null);
  }
}
