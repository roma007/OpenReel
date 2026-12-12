/**
 * 会话与设备标识的本地持久化。
 *
 * 安全约束：令牌只写入各端系统安全存储（桌面 Keychain / 手机·TV SecureStore），
 * 不写 localStorage、不写 SQLite、不打印到日志。键名固定，便于「退出登录」一次清干净。
 */

import type { DeviceInfo, DevicePlatform, SecureStoreAdapter, StoredSession } from './types';

const SESSION_KEY = 'openreel.account.session';
const DEVICE_KEY = 'openreel.account.device';

/** 会话读写：单键 JSON，避免 access/refresh 分两次写导致半更新。 */
export class SessionStore {
  constructor(private secure: SecureStoreAdapter) {}

  async load(): Promise<StoredSession | null> {
    const raw = await this.safeGet(SESSION_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as StoredSession;
      if (!parsed.accessToken || !parsed.refreshToken || !parsed.userId) return null;
      return parsed;
    } catch {
      // 存储内容损坏（极少见）：当作未登录，并清掉脏数据
      await this.safeDelete(SESSION_KEY);
      return null;
    }
  }

  async save(session: StoredSession): Promise<void> {
    await this.secure.set(SESSION_KEY, JSON.stringify(session));
  }

  async clear(): Promise<void> {
    await this.safeDelete(SESSION_KEY);
  }

  private async safeGet(key: string) {
    try {
      return await this.secure.get(key);
    } catch (err) {
      // 安全存储不可用（如 Keychain 被锁）时按未登录处理，不能让设置页崩溃
      console.warn('[cloud] 读取安全存储失败:', (err as Error)?.message);
      return null;
    }
  }

  private async safeDelete(key: string) {
    try {
      await this.secure.delete(key);
    } catch (err) {
      console.warn('[cloud] 清除安全存储失败:', (err as Error)?.message);
    }
  }
}

function randomId(): string {
  const g = globalThis as any;
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  if (g.crypto?.getRandomValues) {
    const bytes = new Uint8Array(16);
    g.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // 兜底：时间 + 随机，仅用于设备标识（非密码学用途）
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * 设备标识：安装时生成一次随机 fingerprint 并持久化。
 *
 * 用途有二：
 * 1. 服务端设备列表 / 设备上限（会员 5 台、免费 1 台）；
 * 2. 试用防刷（同一 fingerprint 30 天内不重复发试用）。
 * 因此**必须稳定**：卸载重装后会变（系统行为），但正常升级不会变。
 */
export class DeviceIdentity {
  /** 进程内缓存：设备标识是稳定随机串，读一次就够。
   *  没有缓存时，同步每 60 秒轮询都会读一次钥匙串，macOS 未获永久授权时会被反复弹窗。 */
  private cached: DeviceInfo | null = null;

  constructor(
    private secure: SecureStoreAdapter,
    private platform: DevicePlatform,
    private name: string
  ) {}

  async get(): Promise<DeviceInfo> {
    if (this.cached) return this.cached;
    try {
      const raw = await this.secure.get(DEVICE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as DeviceInfo;
        if (parsed?.fingerprint) {
          this.cached = { ...parsed, platform: this.platform, name: parsed.name || this.name };
          return this.cached;
        }
      }
    } catch (err) {
      console.warn('[cloud] 读取设备标识失败:', (err as Error)?.message);
    }
    const device: DeviceInfo = { fingerprint: randomId(), platform: this.platform, name: this.name };
    this.cached = device;
    try {
      await this.secure.set(DEVICE_KEY, JSON.stringify(device));
    } catch (err) {
      // 存储失败时至少保证本次运行可用（设备上限会把这台当新设备，可接受）
      console.warn('[cloud] 保存设备标识失败:', (err as Error)?.message);
    }
    return device;
  }

  /** 允许改设备显示名（例如电视里选「客厅电视」），不影响 fingerprint。 */
  async rename(name: string): Promise<void> {
    const current = await this.get();
    this.cached = { ...current, name };
    try {
      await this.secure.set(DEVICE_KEY, JSON.stringify({ ...current, name }));
    } catch (err) {
      console.warn('[cloud] 重命名设备失败:', (err as Error)?.message);
    }
  }
}
