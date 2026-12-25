/**
 * 云同步服务（三端共用，P4）。
 *
 * 把 SyncEngine 接到应用生命周期上，并统一维护「可展示状态」：
 * - 启动 / 回到前台：拉取 + 推送一次（含首次登录初始化判断）
 * - 退到后台 / 播放暂停 / 切集：只推送
 * - 前台每 60 秒：只拉取（无变更时响应 < 1KB）
 *
 * 未登录或非会员时完全静默：不发任何同步请求，也不改本地数据。
 * 首次登录且「本机有数据 + 云端有数据」时进入 `baseline='needed'`，由 UI 弹窗二选一。
 */

import type { DatabaseProvider } from '../db/provider';
import type { AccountClient } from './accountClient';
import { getAccountStore } from './accountStore';
import { SyncEngine, type SyncResult } from './syncEngine';
import { getSyncStore, type SyncTrigger } from './syncStore';

export interface SyncServiceOptions {
  db: DatabaseProvider;
  account: AccountClient;
  /** 前台轮询间隔，默认 60s */
  pollIntervalMs?: number;
  log?: (message: string) => void;
}

export class SyncService {
  readonly engine: SyncEngine;
  private readonly account: AccountClient;
  private readonly pollIntervalMs: number;
  private readonly log: (message: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private unsubscribe: (() => void) | null = null;
  private lastPullAt = 0;
  private lastPushAt = 0;
  private timerPaused = false;
  /** start() 引导账号/首次同步期间置 true，避免账号 store 变更回调重复触发一次同步抢走 startup 触发源。 */
  private bootstrapping = false;

  constructor(options: SyncServiceOptions) {
    let cachedFingerprint: string | null = null;
    this.account = options.account;
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.log = options.log ?? ((m) => console.log(`[Sync] ${m}`));
    this.engine = new SyncEngine({
      db: options.db,
      request: (path, init) => this.account.authedRequest(path, init),
      // 设备指纹进程内只取一次：每次同步（含 60 秒轮询）都读钥匙串会让 macOS
      // 在未获永久授权时反复弹窗；DeviceIdentity 内部也有缓存，这里再兜一层。
      getDeviceFingerprint: async () => {
        if (cachedFingerprint) return cachedFingerprint;
        cachedFingerprint = (await this.account.deviceInfo()).fingerprint;
        return cachedFingerprint;
      },
      log: options.log,
    });
  }

  /** App 启动后调用一次。已登录则静默恢复同步，未登录则什么都不做。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.watchAccount();
    this.bootstrapping = true;
    try {
      await this.bootstrapIfSignedIn();
    } catch (err) {
      // 启动阶段任何失败都不能影响 App 启动，但要留下可排查的日志
      this.log(`启动同步失败：${(err as Error)?.message || err}`);
    } finally {
      this.bootstrapping = false;
    }
    this.startTimer();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** 前台：拉取 + 推送。force 忽略服务端轮询节流。 */
  async onForeground(force = false, trigger: SyncTrigger = 'foreground'): Promise<SyncResult | null> {
    if (!(await this.ensureReady())) return null;
    if (!force && Date.now() - this.lastPullAt < 5_000) return null;
    this.lastPullAt = Date.now();
    return this.run(() => this.engine.syncNow({ force }), trigger);
  }

  /** 退到后台 / 锁屏：把本地改动推上去（10 秒内重复触发只跑一次，避免焦点抖动刷请求）。 */
  async onBackground(): Promise<SyncResult | null> {
    if (!(await this.ensureReady())) return null;
    if (Date.now() - this.lastPushAt < 10_000) return null;
    this.lastPushAt = Date.now();
    return this.run(() => this.engine.pushNow(), 'background');
  }

  /** 播放暂停 / 切集 / 退出播放页：推送（5 秒节流，进度写入本来就很频繁）。 */
  async onPlaybackPause(): Promise<SyncResult | null> {
    if (!(await this.ensureReady())) return null;
    if (Date.now() - this.lastPushAt < 5_000) return null;
    this.lastPushAt = Date.now();
    return this.run(() => this.engine.pushNow(), 'playback');
  }

  /** 前台定时轮询：只拉取。 */
  async tick(): Promise<SyncResult | null> {
    if (!(await this.ensureReady())) return null;
    if (this.timerPaused) return null;
    return this.run(() => this.engine.pullNow(), 'tick');
  }

  /** 「立即同步」按钮。 */
  async syncNow(): Promise<SyncResult | null> {
    if (!(await this.ensureReady())) return null;
    return this.run(() => this.engine.syncNow({ force: true }), 'manual');
  }

  /** 账号页退出登录前调用：尽量把未推送的本地改动先送上去。 */
  async flushBeforeLogout(): Promise<void> {
    try {
      if (this.isSignedIn()) await this.engine.pushNow();
    } catch {
      // 退出流程不能被网络错误阻塞
    }
    await this.engine.resetBookkeeping();
    getSyncStore().getState().reset();
  }

  /** 首次登录：用户选择用本机数据初始化云端，还是从云端覆盖本机。 */
  async chooseBaseline(choice: 'local' | 'cloud'): Promise<void> {
    const store = getSyncStore();
    try {
      if (choice === 'local') {
        store.getState().setBaseline('uploading');
        await this.engine.enqueueAllLocal();
        await this.engine.syncNow({ force: true });
      } else {
        store.getState().setBaseline('downloading');
        await this.engine.pullFromScratch();
      }
      await this.engine.markBaselineDone();
      store.getState().setBaseline('done');
      await this.refreshPending();
    } catch (err) {
      store.getState().setBaseline('needed');
      store.getState().setLastError((err as Error)?.message || '初始化失败，请稍后重试');
    }
  }

  /** 待推送条数（UI 展示）。 */
  async refreshPending(): Promise<void> {
    const n = await this.engine.pendingCount();
    getSyncStore().getState().setPending(n);
  }

  /** 挂起的云端影片（未收录） */
  async listStubs() {
    return this.engine.listStubs();
  }

  // ---------------------------------------------------------------------------

  /** 账号状态变化时自动启停：登录开始同步，退出停止并清空簿记。 */
  private watchAccount(): void {
    if (this.unsubscribe) return;
    const store = getAccountStore();
    this.unsubscribe = store.subscribe((state, prev) => {
      if (
        state.phase === prev.phase &&
        state.user?.id === prev.user?.id &&
        state.membership?.active === prev.membership?.active
      ) {
        return;
      }
      void this.onAccountChanged(prev.phase);
    });
  }

  private async onAccountChanged(prevPhase: string): Promise<void> {
    if (this.bootstrapping) return;
    if (!this.isSignedIn()) {
      if (prevPhase === 'signedIn') {
        // 用户主动退出（账号页已先 flush）或令牌失效：清掉同步簿记，避免换账号串数据
        await this.engine.resetBookkeeping();
        getSyncStore().getState().reset();
      }
      return;
    }
    await this.refreshEnabled();
    if (!this.isMember()) {
      getSyncStore().getState().setBlocked('membership');
      return;
    }
    await this.checkBaseline();
    await this.onForeground(true);
  }

  private isSignedIn(): boolean {
    return getAccountStore().getState().phase === 'signedIn';
  }

  private isMember(): boolean {
    return Boolean(getAccountStore().getState().membership?.active);
  }

  /** 启动时若安全存储里有会话，静默恢复账号状态（不弹任何 UI）。 */
  private async bootstrapIfSignedIn(): Promise<void> {
    const account = getAccountStore();
    if (account.getState().phase === 'unknown') {
      const session = await this.account.getSession();
      if (!session) {
        getSyncStore().getState().setEnabled(false);
        return;
      }
      await account.getState().bootstrap();
    }
    await this.refreshEnabled();
    if (!this.isSignedIn()) return;
    if (!this.isMember()) {
      getSyncStore().getState().setBlocked('membership');
      return;
    }
    try {
      await this.checkBaseline();
    } catch (err) {
      this.log(`初始化判断失败：${(err as Error)?.message || err}`);
      return;
    }
    await this.onForeground(true, 'startup');
  }

  private async refreshEnabled(): Promise<void> {
    const enabled = this.isSignedIn() && this.isMember();
    getSyncStore().getState().setEnabled(enabled);
    if (enabled) {
      getSyncStore().getState().setBlocked(null);
      await this.refreshPending();
    }
  }

  /** 同步前置检查：登录且会员。返回 false 表示本轮不该发请求。 */
  private async ensureReady(): Promise<boolean> {
    if (!this.isSignedIn()) {
      getSyncStore().getState().setEnabled(false);
      return false;
    }
    if (!this.isMember()) {
      getSyncStore().getState().setEnabled(false);
      getSyncStore().getState().setBlocked('membership');
      return false;
    }
    getSyncStore().getState().setEnabled(true);
    return true;
  }

  private async checkBaseline(): Promise<void> {
    const store = getSyncStore();
    const cursor = await this.engine.getCursor();
    if (cursor.full_push_done) {
      store.getState().setBaseline('done');
      return;
    }
    const hasLocal = await this.engine.hasLocalData();
    const { cloudHasData, cloudRecords } = await this.engine.initDecision();
    store.getState().setCloudRecords(cloudRecords);

    if (!cloudHasData) {
      // 云端空：本机有数据就静默上传；没有就直接标记完成
      if (hasLocal) await this.engine.enqueueAllLocal();
      await this.engine.markBaselineDone();
      store.getState().setBaseline('done');
      return;
    }
    if (!hasLocal) {
      // 本机空：直接拉云端（新设备登录）
      await this.engine.pullFromScratch();
      await this.engine.markBaselineDone();
      store.getState().setBaseline('done');
      return;
    }
    // 两边都有数据：等用户选择
    store.getState().setBaseline('needed');
  }

  private async run(fn: () => Promise<SyncResult>, trigger: SyncTrigger): Promise<SyncResult | null> {
    const store = getSyncStore();
    if (store.getState().baseline === 'needed') return null; // 等用户选初始化方向，避免互相覆盖
    if (!store.getState().running) {
      // 并发触发（例如启动同步进行中又收到 focus/60 秒轮询）保留首个触发来源与重置结果
      store.getState().setTrigger(trigger);
      store.getState().setLastResult(null);
    }
    store.getState().setRunning(true);
    try {
      const result = await fn();
      store.getState().setLastResult({
        pulled: result.pulled || 0,
        pushed: result.pushed || 0,
        stubbed: result.stubbed || 0,
      });
      if (result.blocked === 'membership') {
        store.getState().setEnabled(false);
        store.getState().setBlocked('membership');
        store.getState().setLastError('会员已到期，云同步已暂停');
      } else if (result.blocked === 'auth') {
        store.getState().setEnabled(false);
        store.getState().setBlocked('auth');
        store.getState().setLastError('设备已被移出或登录已过期，请重新登录');
      } else if (result.error) {
        store.getState().setLastError(result.error);
      } else {
        store.getState().setBlocked(null);
        store.getState().setLastError(null);
        store.getState().setLastSyncAt(Date.now());
      }
      await this.refreshPending();
      return result;
    } catch (err) {
      store.getState().setLastError((err as Error)?.message || '同步失败');
      throw err;
    } finally {
      store.getState().setRunning(false);
    }
  }

  /** 应用在后台时暂停轮询（各端可通过 setTimerPaused 控制）。 */
  setTimerPaused(paused: boolean): void {
    this.timerPaused = paused;
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    // Node 环境（测试）不阻塞进程退出
    (this.timer as any)?.unref?.();
  }
}

let _service: SyncService | null = null;

/** 各端启动时装配（传入该端的 DatabaseProvider 与 AccountClient）。 */
export function setSyncService(service: SyncService): void {
  _service = service;
}

export function getSyncService(): SyncService {
  if (!_service) throw new Error('[sync] SyncService 尚未初始化，请先在 App 启动处调用 setSyncService()');
  return _service;
}

export function peekSyncService(): SyncService | null {
  return _service;
}
