/**
 * 云同步状态仓库（三端共用，zustand）。
 *
 * 只暴露「可展示」的状态：待推送条数、上次同步时间、失败原因、会员/登录阻断、首次初始化状态。
 * 真正的网络与 SQL 逻辑在 SyncService / SyncEngine，UI 不直接调引擎。
 */

import { create } from 'zustand';

export type SyncBlockedReason = 'membership' | 'auth' | null;

/** 同步触发来源：用于启动自动同步浮窗等 UI 区分来源。 */
export type SyncTrigger = 'startup' | 'foreground' | 'background' | 'playback' | 'tick' | 'manual';

export interface SyncRunResult {
  pulled: number;
  pushed: number;
  stubbed: number;
}

/**
 * 首次登录初始化状态：
 * - unknown：还没判断（未登录/未初始化）
 * - needed：云端已有数据且本机也有数据，等用户选「本机上传」还是「云端覆盖」
 * - uploading / downloading：正在执行用户选择
 * - done：已处理，之后不再弹
 */
export type SyncBaselineState = 'unknown' | 'needed' | 'uploading' | 'downloading' | 'done';

export interface SyncState {
  /** 登录且会员有效时才为 true（由 service 根据账号状态刷新） */
  enabled: boolean;
  /** 待推送条数 */
  pending: number;
  /** 上次成功同步时间（毫秒） */
  lastSyncAt: number | null;
  /** 最近一次失败原因（可直接展示） */
  lastError: string | null;
  /** 阻断原因：会员到期 / 需要重新登录 */
  blocked: SyncBlockedReason;
  /** 正在同步 */
  running: boolean;
  /** 当前/最近一次同步触发来源 */
  trigger: SyncTrigger | null;
  /** 最近一次同步结果计数（启动浮窗展示用） */
  lastResult: SyncRunResult | null;
  baseline: SyncBaselineState;
  /** 云端已有记录数（初始化提示用） */
  cloudRecords: number;

  setEnabled: (enabled: boolean) => void;
  setPending: (pending: number) => void;
  setRunning: (running: boolean) => void;
  setTrigger: (trigger: SyncTrigger | null) => void;
  setLastResult: (result: SyncRunResult | null) => void;
  setLastSyncAt: (at: number | null) => void;
  setLastError: (message: string | null) => void;
  setBlocked: (reason: SyncBlockedReason) => void;
  setBaseline: (state: SyncBaselineState) => void;
  setCloudRecords: (n: number) => void;
  reset: () => void;
}

let _singleton: ReturnType<typeof createSyncStore> | null = null;

function createSyncStore() {
  const initial = {
    enabled: false,
    pending: 0,
    lastSyncAt: null,
    lastError: null,
    blocked: null,
    running: false,
    trigger: null as SyncTrigger | null,
    lastResult: null as SyncRunResult | null,
    baseline: 'unknown' as SyncBaselineState,
    cloudRecords: 0,
  };
  return create<SyncState>()((set) => ({
    ...initial,
    setEnabled: (enabled) => set({ enabled }),
    setPending: (pending) => set({ pending }),
    setRunning: (running) => set({ running }),
    setTrigger: (trigger) => set({ trigger }),
    setLastResult: (lastResult) => set({ lastResult }),
    setLastSyncAt: (lastSyncAt) => set({ lastSyncAt }),
    setLastError: (lastError) => set({ lastError }),
    setBlocked: (blocked) => set({ blocked }),
    setBaseline: (baseline) => set({ baseline }),
    setCloudRecords: (cloudRecords) => set({ cloudRecords }),
    reset: () => set({ ...initial }),
  }));
}

/** 单例（Fast Refresh 安全） */
export function getSyncStore() {
  if (!_singleton) _singleton = createSyncStore();
  return _singleton;
}
