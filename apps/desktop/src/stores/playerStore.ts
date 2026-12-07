import { create } from 'zustand';
import { SystemConfigService, type Episode, type Media, type PlaySource, type WatchHistory } from '@openreel/core';
import { getProvider, getStore } from '../init';
import { prefetchManager } from '../components/player/PrefetchManager';

export interface PlaybackSession {
  episodeId: number;
  media: Media | null;
  episode: Episode | null;
  sources: PlaySource[];
  playSourceId: number | null;
  selectedSourceId: string | null;
  currentTime: number;
  loading: boolean;
  nextEpisode: { id: number; title?: string | null; episodeNumber: number } | null;
  outroThresholdMinutes: number;
  showNextEpisodeOverlay: boolean;
  watchedEpisodes: number[];
  /** 儿童模式下拦截播放的原因；非空时播放器不启动。 */
  blockedReason?: string;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PlayerState {
  session: PlaybackSession | null;
  slotRect: Rect | null;
  volume: number;
  muted: boolean;

  setVolume: (volume: number, muted: boolean) => void;
  openPlayback: (episodeId: number, opts?: { sourceId?: string | null; playSourceId?: number | null; keepPipActive?: boolean }) => Promise<void>;
  switchEpisode: (episodeId: number, opts?: { keepPipActive?: boolean }) => Promise<void>;
  switchEpisodeKeepPip: (episodeId: number) => Promise<void>;
  closePlayback: () => Promise<void>;
  switchCmsSource: (sourceId: string) => Promise<void>;
  handleSourceChange: (source: PlaySource) => void;
  switchLineWithResume: (lineId: number) => Promise<void>;
  flushProgress: () => Promise<void>;
  handleTimeUpdate: (currentTime: number, duration: number) => void;
  /**
   * 当前真实播放位置（秒）。由播放器 timeupdate / pip 回传实时写入（currentTimeRef），
   * 与 `session.currentTime`（仅在开播/换线路/换集时写入的「续播点」）区分开。
   * 任何「把当前进度告诉另一个窗口」的载荷都必须用它，不能用 session.currentTime。
   */
  getPlaybackTime: () => number;
  updateNextEpisode: () => void;
  setSlotRect: (rect: Rect | null) => void;

  pipActive: boolean;
  pipResumePlay: boolean;
  pipStartPaused: boolean;
  setPipActive: (active: boolean, opts?: { resumePlay?: boolean }) => void;
  applyPipTime: (currentTime: number, duration: number) => void;
}

const VOLUME_KEY = 'movie_app_volume';

const currentTimeRef = { value: 0 };
const durationRef = { value: 0 };
const lastSaveRef = { value: 0 };
let loadSeq = 0;

// 跨组件共享的 pip 切集豁免计数（替代 PlayerHost 组件级 useRef）。
// 任何在这期间修改 session.episodeId 的 pip 主导切集都应豁免 subscribe 的关窗逻辑。
let pipSwitchingRef = 0;
export function isPipSwitching(): boolean {
  return pipSwitchingRef > 0;
}

export function buildPipPayload(
  session: NonNullable<ReturnType<typeof usePlayerStore.getState>['session']>,
  currentTime: number,
  anim?: PipAnim,
  videoMeta?: { videoWidth?: number; videoHeight?: number; videoRatio?: number },
): Record<string, unknown> {
  const r = videoMeta?.videoRatio;
  return {
    episodeId: session.episodeId,
    title: session.media?.title ?? '',
    episodeLabel: session.episode ? session.episode.title || `第${session.episode.episodeNumber}集` : '',
    sources: session.sources,
    playSourceId: session.playSourceId,
    currentTime,
    volume: usePlayerStore.getState().volume,
    muted: usePlayerStore.getState().muted,
    nextEpisode: session.nextEpisode,
    outroThresholdMinutes: session.outroThresholdMinutes,
    showNextEpisodeOverlay: session.showNextEpisodeOverlay,
    ...(anim ? { anim } : {}),
    ...(videoMeta?.videoWidth !== undefined ? { videoWidth: videoMeta.videoWidth } : {}),
    ...(videoMeta?.videoHeight !== undefined ? { videoHeight: videoMeta.videoHeight } : {}),
    ...(r !== undefined && Number.isFinite(r) && r > 0 ? { videoRatio: r } : {}),
  };
}

export interface PipAnimRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PipAnim {
  from: PipAnimRect;
  to: PipAnimRect;
}

async function finalSave(session: PlaybackSession | null): Promise<void> {
  if (!session || !session.media) return;
  const dur = durationRef.value;
  if (dur <= 0) return;
  try {
    await getStore()
      .getState()
      .saveWatchProgress(
        session.media.id,
        session.episodeId || null,
        Math.floor(currentTimeRef.value),
        Math.floor(dur),
        session.selectedSourceId ?? session.episode?.sourceId ?? null,
        session.playSourceId ?? null,
      );
    getStore().getState().scheduleRecommendationRecompute();
  } catch (err) {
    console.error('[playerStore] 最终保存观看进度失败:', err);
  }
}

function loadVolumePrefs(): { volume: number; muted: boolean } {
  try {
    const p = localStorage.getItem(VOLUME_KEY);
    if (p) {
      const parsed = JSON.parse(p);
      const volume = typeof parsed.volume === 'number' ? Math.min(1, Math.max(0, parsed.volume)) : 1;
      const muted = parsed.muted === true;
      return { volume, muted };
    }
  } catch {}
  return { volume: 1, muted: false };
}

function saveVolumePrefs(volume: number, muted: boolean): void {
  try {
    localStorage.setItem(VOLUME_KEY, JSON.stringify({ volume, muted }));
  } catch {}
}

export const usePlayerStore = create<PlayerState>((set, get) => {
  const volumePrefs = loadVolumePrefs();
  return {
    session: null,
    slotRect: null,
    volume: volumePrefs.volume,
    muted: volumePrefs.muted,

    setVolume: (volume, muted) => {
      set({ volume, muted });
      saveVolumePrefs(volume, muted);
    },

    setSlotRect: (rect) => {
    const cur = get().slotRect;
    if (
      cur &&
      rect &&
      cur.left === rect.left &&
      cur.top === rect.top &&
      cur.width === rect.width &&
      cur.height === rect.height
    ) {
      return;
    }
    set({ slotRect: rect });
  },

  openPlayback: async (episodeId, opts) => {
    const seq = ++loadSeq;
    const provider = getProvider();
    const prev = get().session;
    await finalSave(prev);
    set({
      ...(opts?.keepPipActive ? {} : { pipActive: false, pipResumePlay: false, pipStartPaused: false }),
      session: {
        episodeId,
        media: null,
        episode: null,
        // 继承旧 sources 占位：loading 期 VideoPlayer 不卸载，元素级全屏不退出；
        // 切集瞬间旧视频出声问题由 PlayerHost.handleNextEpisode 先 pause 原视频消除
        sources: prev?.sources ?? [],
        playSourceId: prev?.playSourceId ?? null,
        selectedSourceId: prev?.selectedSourceId ?? null,
        currentTime: 0,
        loading: true,
        nextEpisode: null,
        outroThresholdMinutes: prev?.outroThresholdMinutes ?? 10,
        showNextEpisodeOverlay: prev?.showNextEpisodeOverlay ?? true,
        watchedEpisodes: [],
      },
    });

    try {
      const ep = await provider.getEpisodeById(episodeId);
      if (seq !== loadSeq) return;
      if (!ep) {
        set((s) =>
          s.session && s.session.episodeId === episodeId
            ? { session: { ...s.session, loading: false, episode: null, media: null, sources: [] } }
            : s,
        );
        return;
      }

      const [media, ps] = await Promise.all([
        provider.getMediaById(ep.mediaId),
        provider.getPlaySourcesByEpisodeId(ep.id),
      ]);
      if (seq !== loadSeq) return;

      // 儿童模式拦截：该媒体未标记为适合儿童时不启动播放
      const kidModeOn = await provider.getKidModeActive();
      if (seq !== loadSeq) return;
      if (kidModeOn && media?.kidSafe !== true) {
        set((s) =>
          s.session && s.session.episodeId === episodeId
            ? {
                session: {
                  ...s.session,
                  loading: false,
                  episode: ep,
                  media,
                  sources: [],
                  blockedReason: '该内容在儿童模式下不可观看',
                },
              }
            : s,
        );
        return;
      }

      const activePs = ps;
      const effective = opts?.sourceId ?? ep.sourceId ?? null;

      let savedEp: WatchHistory | null = null;
      let resume = 0;
      let watched: number[] = [];
      let outro = 10;
      let showOverlay = true;
      if (media) {
        const configService = new SystemConfigService(provider);
        try {
          const [allHistory, playbackConfig] = await Promise.all([
            provider.getAllWatchHistoryByMediaId(media.id),
            configService.getPlaybackConfig(),
          ]);
          if (seq !== loadSeq) return;
          outro = playbackConfig.outroThresholdMinutes;
          showOverlay = playbackConfig.showNextEpisodeOverlay;
          prefetchManager.setConcurrency(playbackConfig.prefetchConcurrency);
          watched = allHistory
            .filter(
              (h) =>
                h.episodeId &&
                h.episodeId !== media.id &&
                (h.progress > 60 || (h.duration > 0 && h.progress / h.duration >= 0.1)),
            )
            .map((h) => h.episodeId as number);
          savedEp = await provider.getWatchHistoryByEpisodeId(media.id, ep.id);
        } catch (err) {
          console.error('[playerStore] 读取观看配置/历史失败:', err);
        }
      }
      if (seq !== loadSeq) return;

      // 播放线路恢复：显式传入线路 → 该集历史上一次线路（progress>0）→ 该源首条。
      // 匹配要求该线路属于解析出的有效源，防止跨源串线。
      let playSourceId: number | null = null;
      const prefLine =
        opts?.playSourceId ??
        (savedEp && savedEp.progress > 0 ? savedEp.playSourceId : null) ??
        null;
      if (prefLine) {
        const byLine = activePs.find(
          (p) => p.id === prefLine && (!effective || p.sourceId === effective),
        );
        playSourceId = byLine?.id ?? null;
      }
      if (!playSourceId) {
        const byCms = effective
          ? activePs.find((p) => p.sourceId === effective) ||
            ps.find((p) => p.sourceId === effective)
          : undefined;
        playSourceId = byCms?.id ?? activePs[0]?.id ?? null;
      }
      const selectedSourceId = playSourceId ? ps.find((p) => p.id === playSourceId)?.sourceId ?? null : null;

      // 续播判定：优先按「定稿线路自己的记忆」进度续播（路线切换后互不覆盖）。
      // 线路记忆缺失（存量数据/无线路）时回退旧逻辑（同媒体+同源+同线路的历史行）。
      let lineSaved: WatchHistory | null = null;
      if (media && playSourceId) {
        try {
          lineSaved = await provider.getWatchLineProgressByPlaySource(media.id, ep.id, playSourceId);
        } catch (err) {
          console.error('[playerStore] 读取线路记忆失败:', err);
        }
        if (seq !== loadSeq) return;
      }
      if (lineSaved && lineSaved.progress > 0) {
        const nearEnd = lineSaved.duration > 0 && lineSaved.progress >= lineSaved.duration - 5;
        if (!nearEnd) resume = lineSaved.progress;
      } else if (savedEp && savedEp.progress > 0) {
        const sameSource = !savedEp.sourceId || savedEp.sourceId === ep.sourceId;
        const sameLine = !savedEp.playSourceId || savedEp.playSourceId === playSourceId;
        const nearEnd = savedEp.duration > 0 && savedEp.progress >= savedEp.duration - 5;
        if (sameSource && sameLine && !nearEnd) resume = savedEp.progress;
      }
      if (seq !== loadSeq) return;

      if (!get().session) return;
      set({
        session: {
          episodeId,
          media,
          episode: ep,
          sources: ps,
          playSourceId,
          selectedSourceId,
          currentTime: resume,
          loading: false,
          nextEpisode: null,
          outroThresholdMinutes: outro,
          showNextEpisodeOverlay: showOverlay,
          watchedEpisodes: watched,
        },
      });
      get().updateNextEpisode();
    } catch (err) {
      console.error('[playerStore] openPlayback 失败:', err);
      if (seq === loadSeq) {
        set((s) =>
          s.session && s.session.episodeId === episodeId
            ? { session: { ...s.session, loading: false } }
            : s,
        );
      }
    }
  },

  switchEpisode: async (episodeId, opts) => {
    const s = get().session;
    if (s?.episodeId === episodeId) return;
    await get().openPlayback(episodeId, opts);
  },

  switchEpisodeKeepPip: async (episodeId) => {
    const s = get().session;
    if (s?.episodeId === episodeId) return;
    pipSwitchingRef += 1;
    try {
      await get().switchEpisode(episodeId, { keepPipActive: true });
      const s2 = get().session;
      if (s2 && s2.episodeId === episodeId) {
        const { emit } = await import('@tauri-apps/api/event');
        // 这里用 s2.currentTime 是**对的**：openPlayback 刚刚把新集的续播点写进 session.currentTime
        // （不是播放中的陈旧值），pip 应当从新集自己的续播点起播。
        void emit('pip://episode', buildPipPayload(s2, s2.currentTime));
      }
    } finally {
      pipSwitchingRef = Math.max(0, pipSwitchingRef - 1);
    }
  },

  switchCmsSource: async (sourceId) => {
    const s = get().session;
    if (!s) return;
    const matching = s.sources.find((p) => p.sourceId === sourceId);
    if (matching && matching.id !== s.playSourceId) {
      await get().switchLineWithResume(matching.id);
      return;
    }
    set({ session: { ...s, selectedSourceId: sourceId, playSourceId: matching?.id ?? s.playSourceId } });
  },

  handleSourceChange: (source) => {
    const s = get().session;
    if (!s) return;
    set({ session: { ...s, playSourceId: source.id, selectedSourceId: source.sourceId } });
  },

  switchLineWithResume: async (lineId) => {
    const s = get().session;
    if (!s || !s.media || !s.episode) return;
    const target = s.sources.find((p) => p.id === lineId);
    if (!target) return;
    if (s.playSourceId === lineId && s.selectedSourceId === target.sourceId) return;
    // 1) 先把当前线路的真实进度落库（保存旧线路记忆，返回后恢复该线路进度）
    await finalSave(s);
    // 2) 读取目标线路自己的记忆，续播到该位置（无记忆从头）
    let resume = 0;
    try {
      const mem = await getProvider().getWatchLineProgressByPlaySource(
        s.media.id,
        s.episode.id,
        lineId,
      );
      if (mem && mem.progress > 0) {
        const nearEnd = mem.duration > 0 && mem.progress >= mem.duration - 5;
        if (!nearEnd) resume = mem.progress;
      }
    } catch (err) {
      console.error('[playerStore] 读取线路记忆失败:', err);
    }
    set({
      session: {
        ...s,
        playSourceId: lineId,
        selectedSourceId: target.sourceId,
        currentTime: resume,
      },
    });
    get().updateNextEpisode();
  },

  flushProgress: async () => {
    await finalSave(get().session);
  },

  handleTimeUpdate: (currentTime, duration) => {
    currentTimeRef.value = currentTime;
    durationRef.value = duration;
    const s = get().session;
    if (!s || s.loading || !s.media || duration <= 0) return;
    const now = Date.now();
    if (now - lastSaveRef.value >= 10000 || Math.floor(currentTime) >= Math.floor(duration) - 2) {
      lastSaveRef.value = now;
      void getStore()
        .getState()
        .saveWatchProgress(
          s.media.id,
          s.episodeId || null,
          Math.floor(currentTime),
          Math.floor(duration),
          s.selectedSourceId ?? s.episode?.sourceId ?? null,
          s.playSourceId ?? null,
        );
      getStore().getState().scheduleRecommendationRecompute();
    }
  },

  getPlaybackTime: () => currentTimeRef.value,

  updateNextEpisode: () => {
    const s = get().session;
    if (!s || !s.episode) return;
    const setNext = (next: PlaybackSession['nextEpisode']) => {
      if ((s.nextEpisode === null) !== (next === null) || s.nextEpisode?.id !== next?.id) {
        set({ session: { ...s, nextEpisode: next } });
        // PIP 数据是打开时的一次性快照：若快照里 nextEpisode 为空（如打开早于剧集列表加载），
        // 这里补算出的正确值不会自动送达 PIP，需重发 pip://episode 让浮窗能显示「下一集」。
        // 注意：这是一次「同一集还在播」的补发，进度必须带真实播放位置（getPlaybackTime），
        // 不能带 session.currentTime —— 那个字段只在开播/换线路时写入，播放期间恒为陈旧值
        // （从头开始看的剧集就是 0），会把 PIP 的定位顶回片头。
        if (usePlayerStore.getState().pipActive) {
          const s2 = get().session;
          if (s2?.episodeId) {
            void import('@tauri-apps/api/event')
              .then(({ emit }) => emit('pip://episode', buildPipPayload(s2, get().getPlaybackTime())))
              .catch(() => {});
          }
        }
      }
    };
    if (!s.media || s.media.type === 'MOVIE') {
      setNext(null);
      return;
    }
    const app = getStore().getState();
    let eps = app.episodes;
    if (s.selectedSourceId) eps = eps.filter((e: any) => e.sourceId === s.selectedSourceId);
    // 剧集列表尚未加载完成时无法判定「是否最后一集」，此时写入 null 会把
    // openPlayback 早于 loadEpisodes 完成所产生的竞态固化为「无下一集」。
    // 保持原值，等 PlayPage 的 [episodes] 依赖重跑本函数再补算。
    if (eps.length === 0 && app.episodesLoading) return;
    const idx = eps.findIndex((e: any) => e.id === s.episode!.id);
    if (idx < 0 || idx >= eps.length - 1) {
      setNext(null);
      return;
    }
    const next = eps[idx + 1];
    setNext({ id: next.id, title: next.title, episodeNumber: next.episodeNumber });
  },

  closePlayback: async () => {
    await finalSave(get().session);
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
    } catch {}
    currentTimeRef.value = 0;
    durationRef.value = 0;
    lastSaveRef.value = 0;
    set({ session: null, slotRect: null });
  },

  pipActive: false,
  pipResumePlay: false,
  pipStartPaused: false,

  setPipActive: (active, opts) => {
    if (active) {
      set({ pipActive: true, pipResumePlay: false, pipStartPaused: false });
    } else {
      set((s) => ({
        pipActive: false,
        pipResumePlay: opts?.resumePlay === true,
        pipStartPaused: s.pipActive ? opts?.resumePlay !== true : s.pipStartPaused,
      }));
    }
  },

  applyPipTime: (currentTime, duration) => {
    currentTimeRef.value = currentTime;
    durationRef.value = duration;
    const s = get().session;
    if (!s || s.loading) return;
    const cur = s.currentTime;
    if (Math.abs(cur - currentTime) > 0.499) set({ session: { ...s, currentTime } });
    get().handleTimeUpdate(currentTime, duration);
  },
  };
});
