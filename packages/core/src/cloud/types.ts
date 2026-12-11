/**
 * 云同步账号体系的公共类型。
 *
 * 三端共用：桌面（Tauri + Keychain）、手机（Expo + SecureStore）、TV（Expo + SecureStore）。
 * 这里只放「与平台无关」的数据结构，任何平台特有的东西（keychain 调用、AsyncStorage）
 * 都放在各端的 adapter 里，本目录不允许 import react/react-native/tauri。
 */

/** 服务端返回的账号信息（GET /api/me -> user） */
export interface CloudUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
}

/** 会员状态。active=false 表示试用/会员都过期，此时不应同步（P5 起服务端返回 402）。 */
export interface CloudMembership {
  active: boolean;
  plan: string | null;
  expiresAt: string | null;
  trialUsed: boolean;
}

/** 一台已登录设备 */
export interface CloudDevice {
  id: string;
  platform: string | null;
  name: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  revoked: boolean;
  /** 是否是当前这台设备 */
  current: boolean;
}

export interface CloudDeviceLimits {
  member: number;
  free: number;
}

/** 本机设备标识：fingerprint 为安装时生成并持久化的随机串，用于设备管理与试用防刷。 */
export interface DeviceInfo {
  fingerprint: string;
  platform: DevicePlatform;
  name: string;
}

export type DevicePlatform = 'desktop' | 'ios' | 'android' | 'tv' | 'web' | 'unknown';

/** 本地保存的会话（只存在系统安全存储里） */
export interface StoredSession {
  userId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  /** accessToken 过期时间（毫秒时间戳） */
  accessExpiresAt: number;
  /** refreshToken 过期时间（毫秒时间戳） */
  refreshExpiresAt: number;
}

export interface LoginResult {
  user: CloudUser;
  membership: CloudMembership;
  session: StoredSession;
}

export interface MeResult {
  user: CloudUser;
  membership: CloudMembership;
  devices: CloudDevice[];
  deviceLimits: CloudDeviceLimits;
  serverTime: string;
}

/** TV 设备码（POST /api/auth/device-code） */
export interface DeviceCodeChallenge {
  code: string;
  expiresIn: number;
  interval: number;
  /** 手机扫码后打开的授权页地址（含域名与 code 参数） */
  approveUrl: string;
}

export type DeviceCodeStatus = 'pending' | 'approved' | 'consumed' | 'expired';

/** 平台安全存储抽象：桌面=Keychain，手机/TV=SecureStore。实现见各端 adapter。 */
export interface SecureStoreAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** 纯内存实现，供测试与「安全存储不可用」时的降级使用。 */
export class MemorySecureStore implements SecureStoreAdapter {
  private map = new Map<string, string>();

  async get(key: string) {
    return this.map.get(key) ?? null;
  }

  async set(key: string, value: string) {
    this.map.set(key, value);
  }

  async delete(key: string) {
    this.map.delete(key);
  }
}

/** 网络响应抽象，避免各端 fetch 类型差异（RN 的 fetch 与 DOM fetch 签名不完全一致） */
export interface CloudResponse {
  status: number;
  json: any;
}

export type CloudFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
) => Promise<CloudResponse>;

/**
 * 业务错误：服务端统一返回 {ok:false,error:{code,message,...}}。
 * code 是给程序判断用的，message 只作为兜底文案（面向用户的话术由 describeCloudError 决定）。
 */
export class CloudApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

/** 未登录 / 登录过期（调用方据此切回未登录态） */
export class CloudAuthRequiredError extends CloudApiError {
  constructor(message = '登录已过期，请重新登录') {
    super(401, 'AUTH_REQUIRED', message);
    this.name = 'CloudAuthRequiredError';
  }
}

/** 把错误翻译成能直接展示给用户的中文文案。 */
export function describeCloudError(err: unknown): string {
  if (err instanceof CloudApiError) {
    switch (err.code) {
      case 'INVALID_CREDENTIALS':
        return '邮箱或密码不正确';
      case 'EMAIL_EXISTS':
        return '该邮箱已注册，请直接登录';
      case 'INVALID_EMAIL':
        return '邮箱格式不正确';
      case 'WEAK_PASSWORD':
        return '密码至少 8 位';
      case 'INVALID_CODE':
      case 'CODE_EXPIRED':
        return '验证码不正确或已过期，请重新获取';
      case 'CODE_LOCKED':
        return '验证码尝试次数过多，请重新获取';
      case 'CODE_TOO_SOON': {
        const wait = Number(err.extra.waitSec || 0);
        return wait > 0 ? `请 ${wait} 秒后再试` : '请求过于频繁，请稍后再试';
      }
      case 'RATE_LIMITED':
        return '操作过于频繁，请稍后再试';
      case 'MAIL_FAILED':
        return '验证码发送失败，请稍后重试';
      case 'DEVICE_LIMIT': {
        const limit = Number(err.extra.limit || 0);
        return limit > 0
          ? `设备数已达上限（${limit} 台），请先在「账号与会员」里下线一台旧设备`
          : '设备数已达上限，请先下线旧设备';
      }
      case 'CODE_NOT_FOUND':
        return '激活码不存在，请检查后重新输入';
      case 'CODE_USED':
        return '该激活码已被使用';
      case 'INVALID_CODE_FORMAT':
        return '激活码格式不正确';
      case 'ACCOUNT_DISABLED':
        return '账号不可用，请联系客服';
      case 'TOKEN_EXPIRED':
      case 'AUTH_REQUIRED':
        return '登录已过期，请重新登录';
      case 'INVALID_PASSWORD':
        return '密码不正确';
      case 'NETWORK':
        return '网络连接失败，请检查网络后重试';
      case 'TIMEOUT':
        return '请求超时，请稍后重试';
      case 'ALREADY_APPROVED':
      case 'CODE_ALREADY_USED':
        return '设备码已被使用或已失效';
      default:
        return err.message || '操作失败，请稍后重试';
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return '操作失败，请稍后重试';
}
