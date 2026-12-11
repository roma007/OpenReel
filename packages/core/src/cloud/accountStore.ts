/**
 * 账号状态仓库（三端共用，zustand）。
 *
 * 约定：
 * - 未登录/未初始化时 phase='unknown'，UI 不应据此弹任何东西（老用户必须完全无感）。
 * - 只有用户主动打开「账号与会员」页，才调用 bootstrap() 读安全存储并请求 /api/me。
 * - 所有动作都返回 boolean 并把面向用户的中文文案放进 error，UI 只管展示，不拼文案。
 */

import { create } from 'zustand';
import type { AccountClient } from './accountClient';
import {
  CloudAuthRequiredError,
  describeCloudError,
  type CloudDevice,
  type CloudDeviceLimits,
  type CloudMembership,
  type CloudUser,
} from './types';

export type AccountPhase = 'unknown' | 'anonymous' | 'signedIn';

export interface AccountState {
  phase: AccountPhase;
  user: CloudUser | null;
  membership: CloudMembership | null;
  devices: CloudDevice[];
  deviceLimits: CloudDeviceLimits;
  /** 正在进行某个动作（按钮 loading） */
  busy: boolean;
  /** 最近一次操作的错误文案（可直接展示） */
  error: string | null;

  bootstrap: (force?: boolean) => Promise<void>;
  sendCode: (email: string, purpose: 'register' | 'reset') => Promise<boolean>;
  register: (email: string, password: string, code: string) => Promise<boolean>;
  login: (email: string, password: string) => Promise<boolean>;
  resetPassword: (email: string, code: string, password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  reloadMe: () => Promise<void>;
  redeem: (code: string) => Promise<string | null>;
  /** 手机端批准电视登录码 */
  approveDeviceCode: (code: string) => Promise<boolean>;
  revokeDevice: (deviceId: string) => Promise<boolean>;
  deleteAccount: (password: string) => Promise<boolean>;
  setMembership: (membership: CloudMembership) => void;
  clearError: () => void;
}

let client: AccountClient | null = null;

/** 各端启动时注入自己的 AccountClient（含平台安全存储实现）。 */
export function setAccountClient(next: AccountClient): void {
  client = next;
}

export function getAccountClient(): AccountClient {
  if (!client) throw new Error('[cloud] AccountClient 尚未初始化，请先在 App 启动处调用 setAccountClient()');
  return client;
}

let _singleton: ReturnType<typeof createAccountStore> | null = null;

function createAccountStore() {
  return create<AccountState>((set, get) => {
    const run = async <T>(fn: () => Promise<T>): Promise<{ ok: boolean; value?: T }> => {
      set({ busy: true, error: null });
      try {
        const value = await fn();
        set({ busy: false });
        return { ok: true, value };
      } catch (err) {
        if (err instanceof CloudAuthRequiredError) {
          set({
            busy: false,
            phase: 'anonymous',
            user: null,
            membership: null,
            devices: [],
            error: describeCloudError(err),
          });
        } else {
          set({ busy: false, error: describeCloudError(err) });
        }
        return { ok: false };
      }
    };

    const applyMe = (me: {
      user: CloudUser;
      membership: CloudMembership;
      devices: CloudDevice[];
      deviceLimits: CloudDeviceLimits;
    }) => {
      set({
        phase: 'signedIn',
        user: me.user,
        membership: me.membership,
        devices: me.devices,
        deviceLimits: me.deviceLimits,
      });
    };

    return {
      phase: 'unknown',
      user: null,
      membership: null,
      devices: [],
      deviceLimits: { member: 5, free: 1 },
      busy: false,
      error: null,

      bootstrap: async (force = false) => {
        if (!force && get().phase !== 'unknown') return;
        set({ busy: true, error: null });
        try {
          const me = await getAccountClient().bootstrap();
          if (me) applyMe(me);
          else set({ phase: 'anonymous' });
        } catch (err) {
          // 网络异常时不要踢回未登录（本地仍有令牌），只记错误，下次进页面再试
          set({ error: describeCloudError(err) });
        } finally {
          set({ busy: false });
        }
      },

      sendCode: async (email, purpose) => {
        const { ok } = await run(() => getAccountClient().sendCode(email, purpose));
        return ok;
      },

      register: async (email, password, code) => {
        const { ok } = await run(async () => {
          await getAccountClient().register(email, password, code);
          const me = await getAccountClient().me();
          applyMe(me);
        });
        return ok;
      },

      login: async (email, password) => {
        const { ok } = await run(async () => {
          await getAccountClient().login(email, password);
          const me = await getAccountClient().me();
          applyMe(me);
        });
        return ok;
      },

      resetPassword: async (email, code, password) => {
        const { ok } = await run(async () => {
          await getAccountClient().resetPassword(email, code, password);
          set({ phase: 'anonymous', user: null, membership: null, devices: [] });
        });
        return ok;
      },

      logout: async () => {
        set({ busy: true, error: null });
        try {
          await getAccountClient().logout();
        } finally {
          set({ busy: false, phase: 'anonymous', user: null, membership: null, devices: [] });
        }
      },

      reloadMe: async () => {
        const { ok, value } = await run(() => getAccountClient().me());
        if (ok && value) applyMe(value);
      },

      /** 兑换成功返回新的到期时间文案片段，失败返回 null（错误已在 error 里） */
      redeem: async (code) => {
        const { ok, value } = await run(() => getAccountClient().redeem(code));
        if (!ok || !value) return null;
        set({ membership: value });
        await get().reloadMe();
        return value.expiresAt;
      },

      /** 手机端批准电视登录码（电视据此自动拿到登录态） */
      approveDeviceCode: async (code) => {
        const { ok } = await run(() => getAccountClient().approveDeviceCode(code));
        if (ok) await get().reloadMe();
        return ok;
      },

      revokeDevice: async (deviceId) => {        const { ok, value } = await run(() => getAccountClient().revokeDevice(deviceId));
        if (value) {
          set({ phase: 'anonymous', user: null, membership: null, devices: [] });
          return ok;
        }
        if (ok) await get().reloadMe();
        return ok;
      },

      deleteAccount: async (password) => {
        const { ok } = await run(() => getAccountClient().deleteAccount(password));
        if (ok) set({ phase: 'anonymous', user: null, membership: null, devices: [] });
        return ok;
      },

      setMembership: (membership) => set({ membership }),

      clearError: () => set({ error: null }),
    };
  });
}

/** 单例（Fast Refresh 安全） */
export function getAccountStore() {
  if (!_singleton) _singleton = createAccountStore();
  return _singleton;
}
