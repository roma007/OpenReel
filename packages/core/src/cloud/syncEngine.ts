/**
 * 云同步引擎（三端共用，P3）。
 *
 * 职责：把本地行为数据（收藏 / 观看进度 / 线路进度 / 不喜欢 / 隐藏分类）通过
 * `/api/sync/push|pull` 与服务端对齐。片库（media/media_source/episode/play_source）永不上传。
 *
 * 关键设计：
 * - 服务端 rev 是唯一权威版本，本地不比较设备时钟；
 * - 本地登录后产生的变更由 SQLite 触发器写入 `sync_outbox`（本文件不写业务表触发同步）；
 * - 应用远端变更时会二次触发 `sync_outbox`，因此每条应用完必须清掉该键的 outbox 行（去回声）；
 * - 冲突裁决只认服务端 rev（谁后写入谁赢）：pull 到的 rev 比本地已应用的新就采用云端，
 *   本地同键待推送的旧改动会被丢弃；push 被服务端拒绝（本地 baseRev 落后）时同样采用云端那份并清掉 outbox；
 * - 拉不到本地媒体（未采集）或本地缺少对应 episode 详情时，完整载荷挂起到 `cloud_stub.pending_payload`，
 *   后续 flushStubs 按需补详情/等采集后再落库，未真正写入业务表绝不删除挂起项；
 * - 幂等：同一次 syncNow 内的 push 失败不会丢 outbox，next_retry_at 指数退避。
 *
 * 不做的事：本文件不判断会员资格（服务端 402 才是唯一闸门），也不做长连接/推送服务。
 */

import type { DatabaseProvider } from '../db/provider';
import { MediaDetailService } from '../services/mediaDetailService';
import { CloudApiError, CloudAuthRequiredError } from './types';

export interface SyncMeta {
  title?: string;
  year?: number;
  type?: string;
  poster?: string;
}

/** 云端有、本机未采集的影片（收藏或进度），供历史/收藏页展示「去采集」。 */
export interface CloudStubItem {
  mediaKey: string;
  title: string | null;
  year: number | null;
  type: string | null;
  posterUrl: string | null;
  kind: SyncKind;
  progress: number;
  duration: number;
  updatedAt: string | null;
}

/** 参与同步的五种行为数据（设置项在 P3b 接入，届时加 'settings'）。 */
export type SyncKind = 'favorite' | 'history' | 'line_progress' | 'dislike' | 'hidden_genre';

interface OutboxRow {
  id: number;
  kind: SyncKind;
  entity_key: string;
  media_id: number | null;
  episode_id: number | null;
  op: 'upsert' | 'delete';
  attempts: number;
  next_retry_at: number;
}

interface RemoteChange {
  kind: SyncKind;
  key: string;
  payload: any;
  deleted: boolean;
  rev: number;
  updatedAt?: string;
}

/** cloud_stub.pending_payload 中的一条挂起变更（同一影片可挂多条历史/线路进度）。 */
interface PendingEntry {
  kind: SyncKind;
  key: string;
  payload: any;
  rev?: number;
  /** 远端记录的更新时间（payload 缺 updatedAt 时用于落库排序） */
  updatedAt?: string;
}

interface HydrateBudget {
  remaining: number;
}

export interface SyncResult {
  pulled: number;
  pushed: number;
  stubbed: number;
  /** 会员到期：服务端 402，本地数据不动 */
  blocked?: 'membership' | 'auth';
  /** 本轮是否因退避未执行 */
  skipped?: boolean;
  error?: string;
}

export interface SyncEngineOptions {
  db: DatabaseProvider;
  /** 带鉴权的通用请求（复用 AccountClient 的续期与 401 重试） */
  request: <T = any>(path: string, init?: { method?: 'GET' | 'POST'; body?: unknown }) => Promise<T>;
  /** 本机设备指纹（与登录时同一个，服务端据此校验设备未被踢出） */
  getDeviceFingerprint: () => Promise<string>;
  batchSize?: number;
  now?: () => number;
  log?: (message: string) => void;
}

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_PUSH_ROUNDS = 3;
/** 同一媒体补详情失败后的重试冷却，避免每 60 秒轮询都打源站。 */
const HYDRATE_RETRY_MS = 10 * 60_000;
/** 单次 flushStubs 最多触发几次按需详情拉取，避免一次同步被大量联网阻塞。 */
const MAX_HYDRATE_PER_FLUSH = 1;
/** 存量修复只做一次（修复的是老版本 flushStubs 误删挂起数据的遗留空缺）。 */
const STUB_REPAIR_MARKER_KIND = '__meta__';
const STUB_REPAIR_MARKER_KEY = 'stub_repair_v1';
/** 一次性清理旧版本跨端 e:<id> 空记录误落成的 episode=0 假历史。 */
const LEGACY_ZERO_CLEANUP_MARKER_KEY = 'legacy_zero_history_cleanup_v1';

function sqliteNow(iso = new Date().toISOString()): string {
  return iso;
}

export class SyncEngine {
  private readonly db: DatabaseProvider;
  private readonly request: SyncEngineOptions['request'];
  private readonly getFingerprint: SyncEngineOptions['getDeviceFingerprint'];
  private readonly batchSize: number;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private inFlight: Promise<SyncResult> | null = null;
  /** 按需详情服务（仅在本端缺 episode 映射时懒加载，用于补出剧集后再落库） */
  private detailService: MediaDetailService | null = null;
  /** mediaId → 上次尝试补详情的时间（节流失败重试） */
  private readonly hydrateAttempts = new Map<number, number>();

  constructor(options: SyncEngineOptions) {
    this.db = options.db;
    this.request = options.request;
    this.getFingerprint = options.getDeviceFingerprint;
    this.batchSize = options.batchSize ?? 200;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((m) => console.log(`[sync] ${m}`));
  }

  /** 待推送条数（UI 显示「N 项待同步」用）。 */
  async pendingCount(): Promise<number> {
    const row = await this.db.selectOne<{ c: number }>(`SELECT COUNT(*) AS c FROM sync_outbox`);
    return row?.c ?? 0;
  }

  /**
   * 一次完整同步：补写挂起进度 → 拉取远端 → 推送本地。
   * 并发调用会复用同一个 Promise，避免两个请求同时改 cursor。
   */
  async syncNow(options: { force?: boolean } = {}): Promise<SyncResult> {
    return this.runGuarded(async (fingerprint, result) => {
      result.pulled = await this.pullAll(fingerprint);
      // 拉取后立即处理挂起记录（按 updated_at 倒序，最新缺失记录优先补详情/落库）
      result.stubbed = await this.flushStubs();
      result.pushed = await this.pushAll(fingerprint);
    });
  }

  /** 只拉取（前台轮询用：无变更时响应 < 1KB）。 */
  async pullNow(): Promise<SyncResult> {
    return this.runGuarded(async (fingerprint, result) => {
      result.pulled = await this.pullAll(fingerprint);
      result.stubbed = await this.flushStubs();
    });
  }

  /** 只推送（退到后台 / 播放暂停 / 切集时用）。 */
  async pushNow(): Promise<SyncResult> {
    return this.runGuarded(async (fingerprint, result) => {
      result.pushed = await this.pushAll(fingerprint);
    });
  }

  private async runGuarded(
    body: (fingerprint: string, result: SyncResult) => Promise<void>
  ): Promise<SyncResult> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const result: SyncResult = { pulled: 0, pushed: 0, stubbed: 0 };
      try {
        const fingerprint = await this.getFingerprint();
        if (!fingerprint) return result;
        await body(fingerprint, result);
        await this.setCursor({ last_error: null });
        return result;
      } catch (err) {
        if (err instanceof CloudAuthRequiredError) {
          result.blocked = 'auth';
          return result;
        }
        if (err instanceof CloudApiError && err.status === 402) {
          result.blocked = 'membership';
          await this.setCursor({ last_error: '会员已到期，同步暂停' });
          return result;
        }
        if (err instanceof CloudApiError && err.status === 403) {
          // 设备被踢出：需要用户重新登录，不在本地重试
          result.blocked = 'auth';
          await this.setCursor({ last_error: '设备已被移出，请重新登录' });
          return result;
        }
        const message = err instanceof Error ? err.message : String(err);
        result.error = message;
        await this.setCursor({ last_error: message });
        this.log(`同步失败：${message}`);
        return result;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  // ---------------------------------------------------------------------------
  // 拉取
  // ---------------------------------------------------------------------------

  private async pullAll(fingerprint: string): Promise<number> {
    try {
      await this.cleanupLegacyZeroEpisodeHistory();
    } catch (err) {
      // 历史脏数据清理失败不能阻塞正常同步
      this.log(`旧版空历史清理失败：${(err as Error)?.message || err}`);
    }
    try {
      await this.repairMissingAppliedStates();
    } catch (err) {
      // 存量修复失败不能阻塞正常同步
      this.log(`存量同步记录修复检查失败：${(err as Error)?.message || err}`);
    }
    let applied = 0;
    for (let guard = 0; guard < 20; guard += 1) {
      const cursor = await this.getCursor();
      const res = await this.request<any>(
        `/sync/pull?since=${cursor.last_pull_rev}&limit=${this.batchSize}&fingerprint=${encodeURIComponent(fingerprint)}`
      );
      const changes: RemoteChange[] = Array.isArray(res?.changes) ? res.changes : [];
      if (changes.length) {
        this.log(`拉取 since=${cursor.last_pull_rev} 返回 ${changes.length} 条 hasMore=${Boolean(res?.hasMore)}`);
      }
      if (!changes.length) {
        break;
      }
      // 逐条应用。注意：不能整批包进 withTransactionAsync —— 移动端该方法为
      // withExclusiveTransactionAsync（独占连接），而 provider 的 select/execute 走外层连接，
      // 两者互相等待会死锁（2026-12-12 实测：包事务后 pull 完全停住）。
      for (const change of changes) {
        try {
          const ok = await this.applyRemote(change);
          if (ok) applied += 1;
        } catch (err) {
          this.log(`应用失败 rev=${change.rev} kind=${change.kind} key=${change.key}：${(err as Error)?.message || err}`);
          throw err;
        }
      }
      const nextSince = Number(res?.nextSince) || cursor.last_pull_rev;
      await this.setCursor({ last_pull_rev: nextSince, last_pull_at: sqliteNow(this.nowIso()) });
      if (!res?.hasMore) break;
    }
    return applied;
  }

  /**
   * 应用一条远端变更。
   * 返回 false 表示跳过（该 rev 已经应用过）。
   *
   * 冲突裁决只认服务端 rev：能走到下面说明服务端这份的 rev 比本地已应用的新，
   * 无论本地有没有待推送的同键改动，一律采用服务端这份（新的一方覆盖旧的一方）。
   *
   * 注意：写业务表会再次触发 SQLite 触发器写 outbox，所以每条最后都要删掉该键的 outbox 行。
   */
  private async applyRemote(change: RemoteChange): Promise<boolean> {
    // 已经应用过的版本（push 后 sync_state 就是这个 rev）：不重复写库，也不计数
    const known = await this.getState(change.kind, change.key);
    if (known && known.rev >= change.rev) {
      return false;
    }

    // 冲突裁决：能以 rev 走到这里，说明服务端这份比本地已应用的版本更新。
    // 本地即便还有没推出去的改动，也一律采用服务端这份（新的一方覆盖旧的一方）；
    // 应用后会删掉该键的 outbox 行，等价于丢弃本地这条旧改动。
    try {
      if (change.deleted) {
        await this.deleteLocal(change.kind, change.key);
      } else {
        const applied = await this.applyLocalChange(change);
        if (!applied) {
          // 本端缺少媒体或对应剧集：保留完整载荷挂起，等 flushStubs 补详情/补采集后再落库
          await this.savePending(change);
        }
      }
      await this.setState(change.kind, change.key, change.rev, change.deleted);
      await this.db.execute(`DELETE FROM sync_outbox WHERE kind = ? AND entity_key = ?`, [
        change.kind,
        change.key,
      ]);
      return true;
    } catch (err) {
      this.log(`应用远端 ${change.kind}/${change.key} 失败：${(err as Error)?.message || err}`);
      throw err;
    }
  }

  private async deleteLocal(kind: SyncKind, key: string): Promise<void> {
    if (kind === 'hidden_genre') {
      await this.db.execute(`DELETE FROM hidden_genre WHERE sub_type = ?`, [key]);
      return;
    }
    const mediaKey = key.split('|')[0];
    const mediaId = await this.resolveMediaId(mediaKey);
    if (mediaId == null) {
      // 本端没有这部片：只移除该实体对应的挂起项（同一影片可能还挂有其它行为数据）
      await this.removePendingEntry(mediaKey, kind, key);
      return;
    }
    if (kind === 'favorite') {
      await this.db.execute(`DELETE FROM favorite WHERE media_id = ?`, [mediaId]);
      return;
    }
    if (kind === 'dislike') {
      await this.db.execute(`DELETE FROM dislike WHERE media_id = ?`, [mediaId]);
      return;
    }
    const episodeKey = key.split('|')[1] || '0';
    const episodeId = await this.resolveEpisodeId(mediaId, episodeKey);
    if (episodeId == null) {
      await this.removePendingEntry(mediaKey, kind, key);
      return;
    }
    if (kind === 'history') {
      await this.db.execute(`DELETE FROM watch_history WHERE media_id = ? AND episode_id = ?`, [
        mediaId,
        episodeId,
      ]);
      return;
    }
    if (kind === 'line_progress') {
      const sourceKey = key.split('|')[2] || '';
      await this.db.execute(
        `DELETE FROM watch_line_progress WHERE media_id = ? AND episode_id = ? AND source_id = ?`,
        [mediaId, episodeId, sourceKey]
      );
    }
  }

  /**
   * 把一条远端（或挂起）非删除载荷写入本地业务表。
   * 返回 true 表示已真正落库（或按业务规则可安全丢弃，如线路映射不到）；
   * 返回 false 表示当前本端缺少媒体/剧集映射，调用方必须保留挂起载荷等待重试。
   */
  private async applyLocalChange(change: RemoteChange, hydrateBudget?: HydrateBudget): Promise<boolean> {
    const payload = change.payload || {};
    if (change.kind === 'hidden_genre') {
      if (!payload.subType && !change.key) return true;
      const subType = String(payload.subType || change.key);
      await this.db.execute(
        `INSERT INTO hidden_genre (sub_type, created_at) VALUES (?, ?)
         ON CONFLICT(sub_type) DO NOTHING`,
        [subType, payload.createdAt || sqliteNow()]
      );
      return true;
    }

    const mediaKey = String(payload.mediaKey || change.key.split('|')[0]);
    const mediaId = await this.resolveMediaId(mediaKey);
    if (mediaId == null) return false;

    if (change.kind === 'favorite') {
      await this.db.execute(
        `INSERT INTO favorite (id, media_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(media_id) DO NOTHING`,
        [`sync-${mediaId}`, mediaId, payload.createdAt || sqliteNow()]
      );
      return true;
    }

    if (change.kind === 'dislike') {
      await this.db.execute(
        `INSERT INTO dislike (media_id, created_at) VALUES (?, ?)
         ON CONFLICT(media_id) DO NOTHING`,
        [mediaId, payload.createdAt || sqliteNow()]
      );
      return true;
    }

    const keyEpisodeKey = change.key.split('|')[1] || '0';
    const payloadEpisodeRaw = payload.episodeKey;
    const payloadEpisodeKey =
      payloadEpisodeRaw === undefined || payloadEpisodeRaw === null || payloadEpisodeRaw === ''
        ? ''
        : String(payloadEpisodeRaw);
    const progressNum = Number(payload.progress) || 0;
    const durationNum = Number(payload.duration) || 0;

    // 旧版本跨端无法映射的 e:<旧设备episodeId> 空记录，payload 里 episodeKey 为 '0' 且全零；
    // 绝不能把它当成电影集 0 写入 watch_history，否则会生成零进度假历史挤占“我的追剧”。
    if (
      (change.kind === 'history' || change.kind === 'line_progress') &&
      keyEpisodeKey.startsWith('e:') &&
      (payloadEpisodeKey === '0' || payloadEpisodeKey === '') &&
      progressNum === 0 &&
      durationNum === 0
    ) {
      return true;
    }

    // 实体键带非 0 剧集段时不能被 payload 的旧 '0' 覆盖（例如 key=s1e1 payload=0）
    let episodeKey = payloadEpisodeKey || keyEpisodeKey || '0';
    if (
      keyEpisodeKey !== '0' &&
      keyEpisodeKey !== '' &&
      (payloadEpisodeKey === '' || payloadEpisodeKey === '0')
    ) {
      episodeKey = keyEpisodeKey;
    }
    let episodeId = await this.resolveEpisodeId(mediaId, episodeKey);
    if (episodeId == null && episodeKey !== '0' && hydrateBudget) {
      // 本端只有片库索引、详情缓存已淘汰/未拉取：按需补详情把 episode 建出来再落库
      const hydrated = await this.tryHydrateMediaDetail(mediaId, hydrateBudget);
      if (hydrated) episodeId = await this.resolveEpisodeId(mediaId, episodeKey);
    }
    if (episodeId == null) return false;

    const updatedAt = payload.updatedAt || change.updatedAt || sqliteNow(this.nowIso());

    if (change.kind === 'history') {
      const existing = await this.db.selectOne<{ id: string }>(
        `SELECT id FROM watch_history WHERE media_id = ? AND (episode_id = ? OR (episode_id IS NULL AND ? = 0)) LIMIT 1`,
        [mediaId, episodeId, episodeId]
      );
      if (existing) {
        await this.db.execute(
          `UPDATE watch_history SET progress = ?, duration = ?, updated_at = ? WHERE id = ?`,
          [progressNum, durationNum, updatedAt, existing.id]
        );
      } else {
        await this.db.execute(
          `INSERT INTO watch_history (id, media_id, episode_id, progress, duration, source_id, play_source_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
          [`sync-${mediaId}-${episodeId}`, mediaId, episodeId, progressNum, durationNum, payload.sourceId || null, updatedAt]
        );
      }
      return true;
    }

    if (change.kind === 'line_progress') {
      const sourceKey = String(payload.sourceKey ?? change.key.split('|')[2] ?? '');
      const playSource = await this.db.selectOne<{ id: number }>(
        `SELECT id FROM play_source WHERE episode_id = ? AND source_id = ? ORDER BY is_active DESC LIMIT 1`,
        [episodeId, sourceKey]
      );
      if (!playSource) return true; // 线路级进度映射不到就丢弃，不影响主进度
      await this.db.execute(
        `INSERT INTO watch_line_progress (media_id, episode_id, play_source_id, source_id, progress, duration, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(media_id, episode_id, play_source_id) DO UPDATE SET
           progress = excluded.progress, duration = excluded.duration, updated_at = excluded.updated_at`,
        [
          mediaId,
          episodeId,
          playSource.id,
          sourceKey,
          progressNum,
          durationNum,
          updatedAt,
        ]
      );
      return true;
    }
    return false;
  }

  /** 补详情并建出 episode/play_source；失败按冷却节流，后续轮询再试。 */
  private async tryHydrateMediaDetail(mediaId: number, budget: HydrateBudget): Promise<boolean> {
    if (budget.remaining <= 0) return false;
    const last = this.hydrateAttempts.get(mediaId);
    if (last != null && this.now() - last < HYDRATE_RETRY_MS) return false;
    budget.remaining -= 1;
    this.hydrateAttempts.set(mediaId, this.now());
    try {
      this.detailService ??= new MediaDetailService(this.db);
      const res = await this.detailService.ensureDetail(mediaId);
      if (!res.ok) {
        this.log(`补详情失败 media=${mediaId}：${res.error || '无可用视频源'}`);
        return false;
      }
      return true;
    } catch (err) {
      this.log(`补详情异常 media=${mediaId}：${(err as Error)?.message || err}`);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 推送
  // ---------------------------------------------------------------------------

  private async pushAll(fingerprint: string): Promise<number> {
    let pushed = 0;
    for (let round = 0; round < MAX_PUSH_ROUNDS; round += 1) {
      const rows = await this.db.select<OutboxRow>(
        `SELECT id, kind, entity_key, media_id, episode_id, op, attempts, next_retry_at
           FROM sync_outbox
          ORDER BY id ASC
          LIMIT ?`,
        [this.batchSize]
      );
      if (!rows.length) return pushed;

      const changes: any[] = [];
      const sendable: OutboxRow[] = [];
      for (const row of rows) {
        const payload = row.op === 'delete' ? null : await this.buildPayload(row);
        if (row.op !== 'delete' && payload == null) {
          // 源行已不存在（本地删了但没留下 delete 记录）：直接清掉，不推无效变更
          await this.db.execute(`DELETE FROM sync_outbox WHERE id = ?`, [row.id]);
          continue;
        }
        changes.push({
          kind: row.kind,
          key: row.entity_key,
          deleted: row.op === 'delete',
          payload,
          baseRev: await this.getStateRev(row.kind, row.entity_key),
        });
        sendable.push(row);
      }
      if (!changes.length) continue;

      let res: any;
      try {
        res = await this.request<any>('/sync/push', {
          method: 'POST',
          body: { device: { fingerprint }, changes },
        });
      } catch (err) {
        await this.markRetry(sendable);
        throw err;
      }

      const applied: Array<{ kind: string; key: string; rev: number }> = Array.isArray(res?.applied)
        ? res.applied
        : [];
      const rejected: Array<{ kind: string; key: string; serverRev: number; payload?: any; deleted?: boolean }> =
        Array.isArray(res?.rejected) ? res.rejected : [];

      for (const item of applied) {
        // sync_state.deleted 必须与「服务端这份实际是删除还是存在」一致，
        // 否则客户端会以为本地还有一条服务端已删除的数据
        const sent = sendable.find((row) => row.kind === item.kind && row.entity_key === item.key);
        await this.setState(item.kind as SyncKind, item.key, item.rev, sent?.op === 'delete');
      }
      if (applied.length) {
        const ids = sendable
          .filter((row) => applied.some((a) => a.kind === row.kind && a.key === row.entity_key))
          .map((row) => row.id);
        if (ids.length) {
          await this.db.execute(
            `DELETE FROM sync_outbox WHERE id IN (${ids.map(() => '?').join(',')})`,
            ids
          );
        }
        pushed += applied.length;
      }

      if (!rejected.length) return pushed;

      // 冲突裁决：服务端 rev 更大 = 服务端那份是后写入的（更新）。
      // 直接采用服务端那份并丢弃本地这条旧改动，不再「本地优先重推」。
      for (const item of rejected) {
        await this.db.execute(`DELETE FROM sync_outbox WHERE kind = ? AND entity_key = ?`, [
          item.kind,
          item.key,
        ]);
        await this.applyRemote({
          kind: item.kind as SyncKind,
          key: item.key,
          rev: item.serverRev,
          deleted: Boolean(item.deleted),
          payload: item.payload ?? null,
        });
        this.log(`冲突裁决 ${item.kind}/${item.key}：远端 rev=${item.serverRev} 更新，采用远端`);
      }
    }
    return pushed;
  }

  private async markRetry(rows: OutboxRow[]): Promise<void> {
    const now = this.now();
    for (const row of rows) {
      const attempts = row.attempts + 1;
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
      await this.db.execute(
        `UPDATE sync_outbox SET attempts = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`,
        [attempts, now + delay, sqliteNow(this.nowIso()), row.id]
      );
    }
  }

  /** 按 outbox 行组装 payload（现读本地行，保证推的是最新值）。 */
  private async buildPayload(row: OutboxRow): Promise<any | null> {
    const mediaId = row.media_id;
    if (row.kind === 'hidden_genre') {
      const hit = await this.db.selectOne<{ sub_type: string; created_at: string }>(
        `SELECT sub_type, created_at FROM hidden_genre WHERE sub_type = ?`,
        [row.entity_key]
      );
      if (!hit) return null;
      return { subType: hit.sub_type, createdAt: hit.created_at };
    }
    if (mediaId == null) return null;

    const meta = await this.readMeta(mediaId);

    if (row.kind === 'favorite') {
      const hit = await this.db.selectOne<{ created_at: string }>(
        `SELECT created_at FROM favorite WHERE media_id = ? LIMIT 1`,
        [mediaId]
      );
      if (!hit) return null;
      return { mediaKey: row.entity_key, createdAt: hit.created_at, meta };
    }

    if (row.kind === 'dislike') {
      const hit = await this.db.selectOne<{ created_at: string }>(
        `SELECT created_at FROM dislike WHERE media_id = ? LIMIT 1`,
        [mediaId]
      );
      if (!hit) return null;
      return { mediaKey: row.entity_key, createdAt: hit.created_at, meta };
    }

    const episodeKey = row.entity_key.split('|')[1] || '0';
    const episodeId = row.episode_id ?? (await this.resolveEpisodeId(mediaId, episodeKey)) ?? 0;

    if (row.kind === 'history') {
      const hit = await this.db.selectOne<{
        progress: number | null;
        duration: number | null;
        source_id: string | null;
        updated_at: string | null;
      }>(
        `SELECT progress, duration, source_id, updated_at FROM watch_history
          WHERE media_id = ? AND (episode_id = ? OR (episode_id IS NULL AND ? = 0))
          ORDER BY updated_at DESC LIMIT 1`,
        [mediaId, episodeId, episodeId]
      );
      if (!hit) return null;
      return {
        mediaKey: row.entity_key.split('|')[0],
        episodeKey,
        progress: hit.progress ?? 0,
        duration: hit.duration ?? 0,
        sourceId: hit.source_id ?? null,
        updatedAt: hit.updated_at ?? sqliteNow(this.nowIso()),
        meta,
      };
    }

    if (row.kind === 'line_progress') {
      const sourceKey = row.entity_key.split('|')[2] || '';
      const hit = await this.db.selectOne<{
        progress: number | null;
        duration: number | null;
        updated_at: string | null;
      }>(
        `SELECT progress, duration, updated_at FROM watch_line_progress
          WHERE media_id = ? AND episode_id = ? AND source_id = ?
          LIMIT 1`,
        [mediaId, episodeId, sourceKey]
      );
      if (!hit) return null;
      return {
        mediaKey: row.entity_key.split('|')[0],
        episodeKey,
        sourceKey,
        progress: hit.progress ?? 0,
        duration: hit.duration ?? 0,
        updatedAt: hit.updated_at ?? sqliteNow(this.nowIso()),
        meta,
      };
    }
    return null;
  }

  private async readMeta(mediaId: number): Promise<SyncMeta | null> {
    const m = await this.db.selectOne<{ title: string; year: number; type: string; poster_url: string | null }>(
      `SELECT title, year, type, poster_url FROM media WHERE id = ?`,
      [mediaId]
    );
    if (!m) return null;
    return {
      title: m.title,
      year: m.year,
      type: m.type,
      poster: m.poster_url || undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // 映射与挂起
  // ---------------------------------------------------------------------------

  /** 跨端 media key → 本地 media_id。找不到返回 null（未采集）。 */
  async resolveMediaId(mediaKey: string): Promise<number | null> {
    if (!mediaKey) return null;
    if (mediaKey.startsWith('id:')) {
      const id = Number(mediaKey.slice(3));
      if (!Number.isFinite(id)) return null;
      const hit = await this.db.selectOne<{ id: number }>(`SELECT id FROM media WHERE id = ?`, [id]);
      return hit?.id ?? null;
    }
    if (mediaKey.startsWith('src:')) {
      const rest = mediaKey.slice(4);
      const sep = rest.indexOf(':');
      if (sep <= 0) return null;
      const sourceId = rest.slice(0, sep);
      const vodId = rest.slice(sep + 1);
      const hit = await this.db.selectOne<{ media_id: number }>(
        `SELECT media_id FROM media_source WHERE source_id = ? AND vod_id = ? LIMIT 1`,
        [sourceId, vodId]
      );
      return hit?.media_id ?? null;
    }
    const hit = await this.db.selectOne<{ id: number }>(`SELECT id FROM media WHERE fingerprint = ? LIMIT 1`, [
      mediaKey,
    ]);
    return hit?.id ?? null;
  }

  /** 跨端 episodeKey（'0' / 's1e3' / 'e:123'）→ 本地 episode_id。电影恒 0。 */
  async resolveEpisodeId(mediaId: number, episodeKey: string): Promise<number | null> {
    if (!episodeKey || episodeKey === '0') return 0;
    const se = /^s(\d+)e(\d+)$/.exec(episodeKey);
    if (se) {
      const season = Number(se[1]);
      const ep = Number(se[2]);
      const hit = await this.db.selectOne<{ id: number }>(
        `SELECT id FROM episode WHERE media_id = ? AND COALESCE(season_number, 1) = ? AND episode_number = ? LIMIT 1`,
        [mediaId, season, ep]
      );
      return hit?.id ?? null;
    }
    if (episodeKey.startsWith('e:')) {
      const id = Number(episodeKey.slice(2));
      if (!Number.isFinite(id)) return null;
      const hit = await this.db.selectOne<{ id: number }>(
        `SELECT id FROM episode WHERE id = ? AND media_id = ? LIMIT 1`,
        [id, mediaId]
      );
      return hit?.id ?? null;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 挂起数据（cloud_stub.pending_payload）
  // ---------------------------------------------------------------------------

  /** 解析挂起载荷；兼容旧版「单条 payload + __kind」格式与新版本多条 entries 格式。 */
  private parsePending(raw: string | null): PendingEntry[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === 2 && Array.isArray(parsed.entries)) {
        return parsed.entries.filter(
          (e: any) => e && typeof e.kind === 'string' && typeof e.key === 'string'
        );
      }
      if (parsed && typeof parsed === 'object') {
        const kind = (parsed.__kind as SyncKind) || 'history';
        const mediaKey = String(parsed.mediaKey || '');
        if (!mediaKey) return [];
        const episodeKey = String(parsed.episodeKey || '0');
        let key = mediaKey;
        if (kind === 'history') key = `${mediaKey}|${episodeKey}`;
        else if (kind === 'line_progress') {
          key = `${mediaKey}|${episodeKey}|${String(parsed.sourceKey || '')}`;
        }
        return [{ kind, key, payload: parsed }];
      }
    } catch {
      // 非法 JSON 视为无挂起项
    }
    return [];
  }

  private serializePending(entries: PendingEntry[]): string {
    return JSON.stringify({ v: 2, entries });
  }

  /** 把一条未能落库的远端变更并入 cloud_stub（同影片可挂多条历史/线路进度）。 */
  private async savePending(change: RemoteChange): Promise<void> {
    const payload = change.payload || {};
    const mediaKey = String(payload.mediaKey || change.key.split('|')[0]);
    if (!mediaKey) return;
    const existing = await this.db.selectOne<{
      pending_payload: string | null;
      title: string | null;
      year: number | null;
      type: string | null;
      poster_url: string | null;
    }>(
      `SELECT pending_payload, title, year, type, poster_url FROM cloud_stub WHERE media_key = ?`,
      [mediaKey]
    );
    const entries = this.parsePending(existing?.pending_payload ?? null).filter(
      (e) => !(e.kind === change.kind && e.key === change.key)
    );
    const cleanPayload: any = { ...payload };
    delete cleanPayload.__kind;
    entries.push({
      kind: change.kind,
      key: change.key,
      payload: cleanPayload,
      rev: change.rev,
      updatedAt: change.updatedAt || payload.updatedAt || undefined,
    });
    const meta = payload.meta || {};
    const yearNum = Number(meta.year);
    const title = typeof meta.title === 'string' && meta.title ? meta.title : existing?.title ?? null;
    const year = Number.isFinite(yearNum) && yearNum > 0 ? Math.floor(yearNum) : existing?.year ?? null;
    const type = meta.type || existing?.type || null;
    const poster = meta.poster || existing?.poster_url || null;
    await this.db.execute(
      `INSERT INTO cloud_stub (media_key, title, year, type, poster_url, pending_payload, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(media_key) DO UPDATE SET
         title = COALESCE(excluded.title, cloud_stub.title),
         year = COALESCE(excluded.year, cloud_stub.year),
         type = COALESCE(excluded.type, cloud_stub.type),
         poster_url = COALESCE(excluded.poster_url, cloud_stub.poster_url),
         pending_payload = excluded.pending_payload,
         updated_at = excluded.updated_at`,
      [
        mediaKey,
        title,
        year,
        type,
        poster,
        this.serializePending(entries),
        sqliteNow(this.nowIso()),
      ]
    );
  }

  /** 移除某个挂起项；同一影片的其它挂起项保留，全部清空才删除 stub 行。 */
  private async removePendingEntry(mediaKey: string, kind: SyncKind, key: string): Promise<void> {
    const existing = await this.db.selectOne<{ pending_payload: string | null }>(
      `SELECT pending_payload FROM cloud_stub WHERE media_key = ?`,
      [mediaKey]
    );
    if (!existing) return;
    const entries = this.parsePending(existing.pending_payload);
    const remaining = entries.filter((e) => !(e.kind === kind && e.key === key));
    if (remaining.length === entries.length) return;
    if (!remaining.length) {
      await this.db.execute(`DELETE FROM cloud_stub WHERE media_key = ?`, [mediaKey]);
      return;
    }
    await this.db.execute(`UPDATE cloud_stub SET pending_payload = ? WHERE media_key = ?`, [
      this.serializePending(remaining),
      mediaKey,
    ]);
  }

  /**
   * 本端采集到云端的片子 / 拉取到详情后，把挂起的进度/收藏补写进本地库。
   * 每条挂起项独立判断：只有真正落库才移除；缺剧集时按需拉详情（限次），失败保留待重试。
   */
  async flushStubs(): Promise<number> {
    const stubs = await this.db.select<{ media_key: string; pending_payload: string | null }>(
      `SELECT media_key, pending_payload FROM cloud_stub
        WHERE pending_payload IS NOT NULL
        ORDER BY updated_at DESC
        LIMIT 50`
    );
    const budget: HydrateBudget = { remaining: MAX_HYDRATE_PER_FLUSH };
    let flushed = 0;
    for (const stub of stubs) {
      const entries = this.parsePending(stub.pending_payload);
      if (!entries.length) {
        await this.db.execute(`DELETE FROM cloud_stub WHERE media_key = ?`, [stub.media_key]);
        continue;
      }
      const remaining: PendingEntry[] = [];
      let appliedAny = false;
      for (const entry of entries) {
        const change: RemoteChange = {
          kind: entry.kind,
          key: entry.key,
          payload: { ...(entry.payload || {}), mediaKey: entry.payload?.mediaKey || stub.media_key },
          deleted: false,
          rev: entry.rev ?? 0,
          updatedAt: entry.updatedAt,
        };
        const applied = await this.applyLocalChange(change, budget);
        if (applied) {
          appliedAny = true;
          flushed += 1;
          // 写库触发的 outbox 回声清掉（不需要回推云端）
          await this.db.execute(`DELETE FROM sync_outbox WHERE kind = ? AND entity_key = ?`, [
            entry.kind,
            entry.key,
          ]);
        } else {
          remaining.push(entry);
        }
      }
      if (!remaining.length) {
        await this.db.execute(`DELETE FROM cloud_stub WHERE media_key = ?`, [stub.media_key]);
      } else if (appliedAny) {
        await this.db.execute(`UPDATE cloud_stub SET pending_payload = ? WHERE media_key = ?`, [
          this.serializePending(remaining),
          stub.media_key,
        ]);
      }
    }
    return flushed;
  }

  /**
   * 一次性清理旧版跨端 e:<旧设备episodeId> 空记录误落成的零进度假历史：
   * 只删除 sync-<mediaId>-0、episode_id=0、progress=0、duration=0，且该媒体确有 e: 云端状态的记录；
   * 删除后清掉触发器产生的 outbox delete，避免把本地清理误推成云端删除。
   */
  private async cleanupLegacyZeroEpisodeHistory(): Promise<void> {
    const done = await this.db.selectOne<{ x: number }>(
      `SELECT 1 AS x FROM sync_state WHERE kind = ? AND entity_key = ? LIMIT 1`,
      [STUB_REPAIR_MARKER_KIND, LEGACY_ZERO_CLEANUP_MARKER_KEY]
    );
    if (done) return;
    const rows = await this.db.select<{ id: string; media_id: number; fingerprint: string | null }>(
      `SELECT wh.id, wh.media_id, m.fingerprint
         FROM watch_history wh
         JOIN media m ON m.id = wh.media_id
        WHERE wh.id LIKE 'sync-%-0'
          AND (wh.episode_id = 0 OR wh.episode_id IS NULL)
          AND COALESCE(wh.progress, 0) = 0
          AND COALESCE(wh.duration, 0) = 0
          AND m.fingerprint IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM sync_state s
             WHERE s.kind = 'history' AND s.deleted = 0
               AND substr(s.entity_key, 1, length(m.fingerprint) + 1) = m.fingerprint || '|'
               AND substr(s.entity_key, length(m.fingerprint) + 2, 2) = 'e:'
          )`
    );
    for (const row of rows) {
      await this.db.execute(`DELETE FROM watch_history WHERE id = ?`, [row.id]);
      if (row.fingerprint) {
        await this.db.execute(
          `DELETE FROM sync_outbox WHERE kind = 'history' AND entity_key = ? AND op = 'delete'`,
          [`${row.fingerprint}|0`]
        );
      }
    }
    if (rows.length) this.log(`旧版空历史清理：删除 ${rows.length} 条零进度假记录`);
    await this.db.execute(
      `INSERT INTO sync_state (kind, entity_key, rev, deleted, updated_at)
       VALUES (?, ?, 1, 0, ?)
       ON CONFLICT(kind, entity_key) DO UPDATE SET updated_at = excluded.updated_at`,
      [STUB_REPAIR_MARKER_KIND, LEGACY_ZERO_CLEANUP_MARKER_KEY, sqliteNow(this.nowIso())]
    );
  }

  /**
   * 一次性存量修复：老版本 flushStubs 会误删未落库的挂起项，同时 sync_state 已推进，
   * 导致这批记录永久缺失。启动后首次拉取前扫描 history/line_progress 的 sync_state，
   * 找出「服务端已应用但本端业务表不存在」的条目，清状态并回退游标重拉（重拉后进入挂起/补详情流程）。
   */
  private async repairMissingAppliedStates(): Promise<void> {
    const done = await this.db.selectOne<{ x: number }>(
      `SELECT 1 AS x FROM sync_state WHERE kind = ? AND entity_key = ? LIMIT 1`,
      [STUB_REPAIR_MARKER_KIND, STUB_REPAIR_MARKER_KEY]
    );
    if (done) return;

    const states = await this.db.select<{ kind: string; entity_key: string; rev: number }>(
      `SELECT kind, entity_key, rev FROM sync_state
        WHERE deleted = 0 AND kind IN ('history', 'line_progress')
        ORDER BY rev ASC`
    );
    const missing: Array<{ kind: SyncKind; key: string; rev: number }> = [];

    if (states.length) {
      const outboxDeletes = new Set(
        (
          await this.db.select<{ kind: string; entity_key: string }>(
            `SELECT kind, entity_key FROM sync_outbox WHERE op = 'delete'`
          )
        ).map((r) => `${r.kind}|${r.entity_key}`)
      );
      const pendingRows = await this.db.select<{ media_key: string; pending_payload: string | null }>(
        `SELECT media_key, pending_payload FROM cloud_stub WHERE pending_payload IS NOT NULL`
      );
      const pendingKeys = new Set<string>();
      for (const row of pendingRows) {
        for (const e of this.parsePending(row.pending_payload)) {
          pendingKeys.add(`${e.kind}|${e.key}`);
        }
      }
      const histRows = await this.db.select<{ media_id: number; episode_id: number | null }>(
        `SELECT media_id, episode_id FROM watch_history`
      );
      const histSet = new Set(histRows.map((r) => `${r.media_id}:${r.episode_id ?? 0}`));
      const lineRows = await this.db.select<{
        media_id: number;
        episode_id: number | null;
        source_id: string | null;
      }>(`SELECT media_id, episode_id, source_id FROM watch_line_progress`);
      const lineSet = new Set(
        lineRows.map((r) => `${r.media_id}:${r.episode_id ?? 0}:${r.source_id ?? ''}`)
      );
      const mediaCache = new Map<string, number | null>();
      const epCache = new Map<string, number | null>();

      for (const st of states) {
        const kind = st.kind as SyncKind;
        if (outboxDeletes.has(`${kind}|${st.entity_key}`)) continue;
        if (pendingKeys.has(`${kind}|${st.entity_key}`)) continue;
        const parts = st.entity_key.split('|');
        const mediaKey = parts[0];
        const episodeKey = parts[1] || '0';
        const sourceKey = parts[2] || '';
        let mediaId = mediaCache.get(mediaKey);
        if (mediaId === undefined) {
          mediaId = await this.resolveMediaId(mediaKey);
          mediaCache.set(mediaKey, mediaId);
        }
        let present = false;
        if (mediaId != null) {
          const cacheKey = `${mediaId}:${episodeKey}`;
          let episodeId = epCache.get(cacheKey);
          if (episodeId === undefined) {
            episodeId = await this.resolveEpisodeId(mediaId, episodeKey);
            epCache.set(cacheKey, episodeId);
          }
          if (episodeId != null) {
            present =
              kind === 'history'
                ? histSet.has(`${mediaId}:${episodeId}`)
                : lineSet.has(`${mediaId}:${episodeId}:${sourceKey}`);
          }
        }
        if (!present) missing.push({ kind, key: st.entity_key, rev: Number(st.rev) || 0 });
      }
    }

    if (missing.length) {
      for (const m of missing) {
        await this.db.execute(`DELETE FROM sync_state WHERE kind = ? AND entity_key = ?`, [m.kind, m.key]);
      }
      const revs = missing.map((m) => m.rev).filter((r) => Number.isFinite(r) && r > 0);
      const minRev = revs.length ? Math.min(...revs) : 0;
      if (minRev > 0) {
        const cursor = await this.getCursor();
        if (cursor.last_pull_rev >= minRev) {
          await this.setCursor({ last_pull_rev: minRev - 1 });
        }
      }
      this.log(`存量修复：${missing.length} 条已应用记录本机缺失，回退游标至 rev=${Math.max(0, minRev - 1)} 重拉`);
    }

    await this.db.execute(
      `INSERT INTO sync_state (kind, entity_key, rev, deleted, updated_at)
       VALUES (?, ?, 1, 0, ?)
       ON CONFLICT(kind, entity_key) DO UPDATE SET updated_at = excluded.updated_at`,
      [STUB_REPAIR_MARKER_KIND, STUB_REPAIR_MARKER_KEY, sqliteNow(this.nowIso())]
    );
  }

  /** 本机是否已有可同步的行为数据（首次登录弹窗判断用）。 */
  async hasLocalData(): Promise<boolean> {
    const row = await this.db.selectOne<{ c: number }>(
      `SELECT (SELECT COUNT(*) FROM favorite) + (SELECT COUNT(*) FROM watch_history)
            + (SELECT COUNT(*) FROM dislike) + (SELECT COUNT(*) FROM hidden_genre) AS c`
    );
    return (row?.c ?? 0) > 0;
  }

  /** 标记「首次初始化」已处理，之后不再弹选择框。 */
  async markBaselineDone(): Promise<void> {
    await this.setCursor({ full_push_done: 1 });
  }

  /** 当前挂起的云端进度（P4 用于「继续观看」展示未收录影片）。 */
  async listStubs(): Promise<CloudStubItem[]> {
    const rows = await this.db.select<any>(
      `SELECT media_key AS mediaKey, title, year, type, poster_url AS posterUrl,
              pending_payload AS pendingPayload, updated_at AS updatedAt
         FROM cloud_stub ORDER BY updated_at DESC`
    );
    const items: CloudStubItem[] = [];
    const timeOf = (e: PendingEntry): number => {
      const t = Date.parse(String(e.payload?.updatedAt || ''));
      return Number.isFinite(t) ? t : 0;
    };
    const toItem = (row: any, entry: PendingEntry): CloudStubItem => ({
      mediaKey: row.mediaKey,
      title: row.title,
      year: row.year,
      type: row.type,
      posterUrl: row.posterUrl,
      kind: entry.kind,
      progress: Number(entry.payload?.progress) || 0,
      duration: Number(entry.payload?.duration) || 0,
      updatedAt: entry.payload?.updatedAt || row.updatedAt,
    });
    for (const r of rows) {
      const entries = this.parsePending(r.pendingPayload);
      if (!entries.length) continue;
      const sorted = [...entries].sort((a, b) => timeOf(b) - timeOf(a));
      const fav = sorted.find((e) => e.kind === 'favorite');
      if (fav) items.push(toItem(r, fav));
      const progressEntry =
        sorted.find((e) => e.kind !== 'favorite' && e.kind !== 'dislike') ??
        sorted.find((e) => e.kind === 'dislike');
      if (progressEntry) items.push(toItem(r, progressEntry));
    }
    return items;
  }

  // ---------------------------------------------------------------------------
  // 存量初始化（首次登录）
  // ---------------------------------------------------------------------------

  /**
   * 把本机现有行为数据一次性写入 outbox（服务端为空时使用：用本机数据初始化云端）。
   * 幂等：INSERT OR IGNORE，不覆盖已有的待推送变更。
   */
  async enqueueAllLocal(): Promise<number> {
    const statements: Array<[string, any[]]> = [];
    const mediaKeySql = `COALESCE(m.fingerprint,
      (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = m.id ORDER BY source_id LIMIT 1),
      'id:' || m.id)`;
    const episodeKeySql = `CASE WHEN x.episode_id IS NULL OR x.episode_id = 0 THEN '0'
      ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = x.episode_id), 'e:' || x.episode_id) END`;

    statements.push([
      `INSERT OR IGNORE INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
       SELECT 'favorite', ${mediaKeySql}, m.id, 'upsert', datetime('now'), datetime('now')
         FROM favorite x JOIN media m ON m.id = x.media_id`,
      [],
    ]);
    statements.push([
      `INSERT OR IGNORE INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
       SELECT 'dislike', ${mediaKeySql}, m.id, 'upsert', datetime('now'), datetime('now')
         FROM dislike x JOIN media m ON m.id = x.media_id`,
      [],
    ]);
    statements.push([
      `INSERT OR IGNORE INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
       SELECT 'history', ${mediaKeySql} || '|' || ${episodeKeySql}, m.id, x.episode_id, 'upsert', datetime('now'), datetime('now')
         FROM watch_history x JOIN media m ON m.id = x.media_id`,
      [],
    ]);
    statements.push([
      `INSERT OR IGNORE INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
       SELECT 'line_progress', ${mediaKeySql} || '|' || ${episodeKeySql} || '|' || COALESCE(x.source_id, ''),
              m.id, x.episode_id, 'upsert', datetime('now'), datetime('now')
         FROM watch_line_progress x JOIN media m ON m.id = x.media_id`,
      [],
    ]);
    statements.push([
      `INSERT OR IGNORE INTO sync_outbox (kind, entity_key, op, created_at, updated_at)
       SELECT 'hidden_genre', sub_type, 'upsert', datetime('now'), datetime('now') FROM hidden_genre`,
      [],
    ]);

    const before = await this.pendingCount();
    for (const [sql, params] of statements) {
      await this.db.execute(sql, params);
    }
    return (await this.pendingCount()) - before;
  }

  /** 云端为空 → 用本机数据初始化；云端有数据 → 调用方决定是否 pull 覆盖本机。 */
  async initDecision(): Promise<{ cloudHasData: boolean; cloudRecords: number }> {
    const res = await this.request<any>('/sync/status');
    return { cloudHasData: Boolean(res?.hasData), cloudRecords: Number(res?.records) || 0 };
  }

  /** 退出登录/切换账号：清空同步簿记（不动业务数据）。 */
  async resetBookkeeping(): Promise<void> {
    await this.db.execute(`DELETE FROM sync_outbox`);
    await this.db.execute(`DELETE FROM sync_state`);
    await this.db.execute(`DELETE FROM sync_cursor`);
    await this.db.execute(`DELETE FROM cloud_stub`);
    this.hydrateAttempts.clear();
  }

  /** 强制全量拉取（换机时「从云端覆盖本机」）。 */
  async pullFromScratch(): Promise<number> {
    await this.db.execute(`UPDATE sync_cursor SET last_pull_rev = 0`);
    const fingerprint = await this.getFingerprint();
    return this.pullAll(fingerprint);
  }

  // ---------------------------------------------------------------------------
  // 游标 / 状态
  // ---------------------------------------------------------------------------

  async getCursor(): Promise<{ last_pull_rev: number; full_push_done: number }> {
    const row = await this.db.selectOne<{ last_pull_rev: number; full_push_done: number }>(
      `SELECT last_pull_rev, full_push_done FROM sync_cursor WHERE id = 1`
    );
    if (row) return row;
    await this.db.execute(
      `INSERT OR IGNORE INTO sync_cursor (id, last_pull_rev, full_push_done) VALUES (1, 0, 0)`
    );
    return { last_pull_rev: 0, full_push_done: 0 };
  }

  private async setCursor(patch: Partial<{ last_pull_rev: number; last_push_at: string; last_pull_at: string; full_push_done: number; last_error: string | null }>): Promise<void> {
    await this.getCursor();
    const fields = Object.keys(patch);
    if (!fields.length) return;
    const assignments = fields.map((f) => `${f} = ?`).join(', ');
    const values = fields.map((f) => (patch as any)[f]);
    await this.db.execute(`UPDATE sync_cursor SET ${assignments} WHERE id = 1`, values);
  }

  private async getStateRev(kind: SyncKind, key: string): Promise<number> {
    const row = await this.db.selectOne<{ rev: number }>(
      `SELECT rev FROM sync_state WHERE kind = ? AND entity_key = ?`,
      [kind, key]
    );
    return row?.rev ?? 0;
  }

  private async getState(kind: SyncKind, key: string): Promise<{ rev: number; deleted: boolean } | null> {
    const row = await this.db.selectOne<{ rev: number; deleted: number }>(
      `SELECT rev, deleted FROM sync_state WHERE kind = ? AND entity_key = ?`,
      [kind, key]
    );
    return row ? { rev: row.rev, deleted: Boolean(row.deleted) } : null;
  }

  private async setState(kind: SyncKind, key: string, rev: number, deleted: boolean): Promise<void> {
    await this.db.execute(
      `INSERT INTO sync_state (kind, entity_key, rev, deleted, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(kind, entity_key) DO UPDATE SET
         rev = excluded.rev, deleted = excluded.deleted, updated_at = excluded.updated_at`,
      [kind, key, rev, deleted ? 1 : 0, sqliteNow(this.nowIso())]
    );
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }
}
