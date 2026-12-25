import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Modal, Pressable, Switch, Animated, Easing } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { getSyncStore, peekSyncService, type CloudStubItem } from '@openreel/core';
import { useFocusEffect } from '@react-navigation/native';
import { useAppStore, getProvider } from '../useAppStore';
import { usePrivacyConsentStore } from '../stores/privacyStore';
import { useThemeColors } from '../themes/useThemeColors';
import { useThemeStore } from '../themes/store';
import { useScaledFontSize } from '../themes/useScaledFontSize';
import { hexToRgba } from '../themes/colorUtils';
import MediaCard from '../components/MediaCard';
import PosterImage from '../components/PosterImage';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import UsageGuideModal, { willShowUsageGuideThisLaunch } from '../components/UsageGuideModal';
import CollectGuideModal from '../components/CollectGuideModal';
import CategoryHeader from '../components/CategoryHeader';
import BlurredBackground from '../components/BlurredBackground';
import { KidLockBanner } from '../components/KidLockBanner';
import type { Media, Episode, UserUsageType, WatchHistory } from '@openreel/core';
import { getSplashStore } from '@openreel/core';
import { radius } from '../themes/radiusTokens';
import { openMediaPlay } from '../utils/openMediaPlay';
import { Sparkles, Film, Tv, Clock, Heart, X, Trophy, ChevronRight } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';

const HINT_SHOW_KEY = 'home_delete_hint_shown_count_v4';
const HINT_MAX_SHOWS = 3;
const HINT_STAY_MS = 5000;
const HINT_FADE_MS = 600;

function TvPosterCard({ media, epLabel, progressPct, editing, onPress, onLongPress, onDelete }: {
  media: Media;
  epLabel: string | null;
  progressPct: number;
  editing: boolean;
  onPress: () => void;
  onLongPress: () => void;
  onDelete: () => void;
}) {
  const colors = useThemeColors();
  const cardOpacity = useThemeStore((s) => s.cardOpacity);
  const surfaceBg = hexToRgba(colors.surface, cardOpacity / 100);
  const s = useScaledFontSize();
  const shakeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!editing) {
      shakeAnim.stopAnimation();
      shakeAnim.setValue(0);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(shakeAnim, { toValue: 1, duration: 60, useNativeDriver: true }),
        Animated.timing(shakeAnim, { toValue: -1, duration: 60, useNativeDriver: true }),
        Animated.timing(shakeAnim, { toValue: 0.6, duration: 60, useNativeDriver: true }),
        Animated.timing(shakeAnim, { toValue: -0.6, duration: 60, useNativeDriver: true }),
        Animated.timing(shakeAnim, { toValue: 0, duration: 60, useNativeDriver: true }),
      ])
    );
    anim.start();
    return () => anim.stop();
  }, [editing, shakeAnim]);

  const shakeRotate = shakeAnim.interpolate({
    inputRange: [-1, 1],
    outputRange: ['-2deg', '2deg'],
  });

  const styles = useMemo(() => StyleSheet.create({
    card: {
      width: 100,
      marginRight: 10,
    },
    posterWrap: {
      position: 'relative',
    },
    poster: {
      width: 100,
      height: 150,
      borderRadius: radius.md,
      overflow: 'hidden',
      backgroundColor: surfaceBg,
    },
    posterImg: {
      width: '100%',
      height: '100%',
    },
    posterPlaceholder: {
      width: '100%',
      height: '100%',
      alignItems: 'center',
      justifyContent: 'center',
    },
    info: {
      paddingHorizontal: 6,
      paddingTop: 6,
    },
    title: {
      fontSize: s(12),
      color: colors.text,
    },
    episode: {
      fontSize: s(10),
      color: colors.textSecondary,
      marginTop: 2,
    },
    progressBar: {
      height: 4,
      backgroundColor: colors.trackBg,
      borderRadius: radius.progress,
      overflow: 'hidden',
      marginTop: 4,
    },
    progressFill: {
      height: '100%',
      backgroundColor: colors.mutedForeground,
      borderRadius: radius.progress,
    },
    deleteBadge: {
      position: 'absolute',
      top: 5,
      right: 5,
      width: 22,
      height: 22,
      borderRadius: 11,
      backgroundColor: colors.error,
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 10,
    },
  }), [colors, surfaceBg, s]);

  return (
    <TouchableOpacity
      style={styles.card}
      onPress={() => { if (!editing) onPress(); }}
      onLongPress={onLongPress}
    >
      <Animated.View style={{ transform: [{ rotate: shakeRotate }] }}>
        <View style={styles.posterWrap}>
          <View style={styles.poster}>
            {media.posterUrl ? (
              <PosterImage uri={media.posterUrl} style={styles.posterImg} placeholder={<Text style={{ fontSize: s(11), color: colors.mutedForeground }}>无封面</Text>} />
            ) : (
              <View style={styles.posterPlaceholder}>
                <Text style={{ fontSize: s(11), color: colors.mutedForeground }}>无封面</Text>
              </View>
            )}
          </View>
          {editing && (
            <TouchableOpacity style={styles.deleteBadge} onPress={onDelete} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
              <X size={12} color="#fff" />
            </TouchableOpacity>
          )}
        </View>
        <View style={styles.info}>
          <Text style={styles.title} numberOfLines={1}>{media.title}</Text>
          {epLabel && <Text style={styles.episode} numberOfLines={1}>{epLabel}</Text>}
          <View style={styles.progressBar}>
            <View style={[styles.progressFill, { width: `${progressPct}%` }]} />
          </View>
        </View>
      </Animated.View>
    </TouchableOpacity>
  );
}

function DeleteHintBubble({ onDone }: { onDone: () => void }) {
  const colors = useThemeColors();
  const s = useScaledFontSize();
  const opacity = useRef(new Animated.Value(0)).current;
  const doneRef = useRef(false);
  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const bubbleStyle = useMemo(() => ({
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    backgroundColor: hexToRgba(colors.mutedForeground, 0.12),
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    marginLeft: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: hexToRgba(colors.mutedForeground, 0.35),
  }), [colors.mutedForeground]);

  useEffect(() => {
    const t0 = setTimeout(() => {
      Animated.timing(opacity, {
        toValue: 1,
        duration: HINT_FADE_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start(() => {
        const t1 = setTimeout(() => {
          Animated.timing(opacity, {
            toValue: 0,
            duration: HINT_FADE_MS,
            easing: Easing.in(Easing.quad),
            useNativeDriver: true,
          }).start(() => {
            if (doneRef.current) return;
            doneRef.current = true;
            onDone();
          });
        }, HINT_STAY_MS);
        timersRef.current.push(t1);
      });
    }, 16);
    timersRef.current.push(t0);
    return () => {
      timersRef.current.forEach(clearTimeout);
      opacity.stopAnimation();
    };
  }, [opacity, onDone]);

  return (
    <Animated.View style={[bubbleStyle, { opacity }]} pointerEvents="none">
      <Text style={{ fontSize: s(10), color: colors.mutedForeground, fontWeight: '500' }} numberOfLines={1}>长按卡片可删除</Text>
    </Animated.View>
  );
}

export default function HomeScreen() {
  const navigation = useNavigation<any>();
  const provider = getProvider();
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const cardOpacity = useThemeStore((s) => s.cardOpacity);
  const cardBg = hexToRgba(colors.card, cardOpacity / 100);
  const surfaceBg = hexToRgba(colors.surface, cardOpacity / 100);
  const s = useScaledFontSize();
  const {
    favorites, watchHistory, watchHistoryCount,
    loadFavorites, loadWatchHistory,
    removeHistoryItem,
    userUsageTypes, loadUserUsageTypes,
    collectLatest, isCollecting: storeLoading,
    videoSources, loadVideoSources,
  } = useAppStore();
  const splashPhase = getSplashStore()((s) => s.phase);

  const [editMode, setEditMode] = useState(false);

  const [favMediaList, setFavMediaList] = useState<Media[]>([]);
  const [historyMediaList, setHistoryMediaList] = useState<Media[]>([]);
  const [cloudStubs, setCloudStubs] = useState<CloudStubItem[]>([]);
  const lastSyncAt = getSyncStore()((st) => st.lastSyncAt);
  const [episodeMap, setEpisodeMap] = useState<Record<string, Episode>>({});
  const [watchedHistoryMap, setWatchedHistoryMap] = useState<Record<string, WatchHistory[]>>({});
  const [episodeTotalMap, setEpisodeTotalMap] = useState<Record<string, number>>({});
  const [sourceTotalMap, setSourceTotalMap] = useState<Record<string, Record<string, number>>>({});
  const [latestMedia, setLatestMedia] = useState<Media[]>([]);
  const [quickKeyword, setQuickKeyword] = useState('');
  const [relaxYear, setRelaxYear] = useState(false);

  const [sourcesChecked, setSourcesChecked] = useState(false);

  const [hintVisible, setHintVisible] = useState(false);
  const hintLockRef = useRef(false);

  const handleHintDone = useCallback(() => {
    setHintVisible(false);
    if (hintLockRef.current) return;
    hintLockRef.current = true;
    AsyncStorage.getItem(HINT_SHOW_KEY)
      .then((raw) => {
        const count = raw ? parseInt(raw, 10) || 0 : 0;
        return AsyncStorage.setItem(HINT_SHOW_KEY, String(count + 1));
      })
      .catch(() => {})
      .finally(() => {
        hintLockRef.current = false;
      });
  }, []);

  useEffect(() => {
    loadVideoSources().then(() => setSourcesChecked(true));
  }, []);

  // 添加视频源引导弹窗一次性防重入：loadVideoSources 一次加载会两次 set videoSources
  //（第 1 次数据、第 2 次补 mediaCount），effect 会连弹两个相同弹窗。以「一轮空源状态只弹一次」
  // 为界：有源时复位标记，冷启动内存标记自然复位（未配源时下次打开仍会弹）。
  const sourceGuideShownRef = useRef(false);
  const [sourceGuideVisible, setSourceGuideVisible] = useState(false);
  // 本次启动的「选择使用方式」是否已结束（结束后才轮到「添加视频源」引导）
  const [usageGuideDone, setUsageGuideDone] = useState(false);
  // 本次启动的「去采集」引导状态（有源但片库为空时弹一次）
  const [collectGuideVisible, setCollectGuideVisible] = useState(false);
  const collectGuideShownRef = useRef(false);
  // 隐私政策未同意前不弹首页引导：RN Modal 在原生层，会盖住隐私弹窗的正文与复选框
  const privacyAgreed = usePrivacyConsentStore((st) => st.agreed);

  const closeSourceGuide = useCallback(() => {
    setSourceGuideVisible(false);
  }, []);

  const handleSourceGuideAiImport = useCallback(() => {
    setSourceGuideVisible(false);
    navigation.navigate('AiSourceImport');
  }, [navigation]);

  const handleSourceGuideManualAdd = useCallback(() => {
    setSourceGuideVisible(false);
    navigation.navigate('SourceManager');
  }, [navigation]);

  useEffect(() => {
    // 隐私政策同意前不弹引导弹窗，同意后（privacyAgreed 变 true）effect 重跑自动补齐
    if (!privacyAgreed) return;
    // 顺序：先「选择你的使用方式」，关闭后再（无源时）弹「添加视频源」
    if (willShowUsageGuideThisLaunch()) {
      setUsageGuideDone(false);
      return;
    }
    // 本会话的使用方式引导已经处理完（弹过或因为已选过而跳过）→ 允许后续引导
    if (!usageGuideDone) {
      setUsageGuideDone(true);
      return;
    }
    if (videoSources.length > 0) {
      sourceGuideShownRef.current = false;
      setSourceGuideVisible(false);
      return;
    }
    if (sourcesChecked && usageGuideDone && !sourceGuideShownRef.current) {
      sourceGuideShownRef.current = true;
      setSourceGuideVisible(true);
    }
  }, [sourcesChecked, videoSources, privacyAgreed, usageGuideDone]);

  // 有视频源但片库为空 → 弹「去采集」引导（每次启动最多一次）
  useEffect(() => {
    if (!privacyAgreed || !sourcesChecked || !usageGuideDone) return;
    if (videoSources.length === 0) return;
    if (collectGuideShownRef.current) return;
    let cancelled = false;
    provider
      .listMedia({ page: 1, pageSize: 1 })
      .then((r) => {
        if (cancelled || collectGuideShownRef.current) return;
        if (((r as any)?.meta?.total ?? 0) === 0) {
          collectGuideShownRef.current = true;
          setCollectGuideVisible(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [privacyAgreed, sourcesChecked, usageGuideDone, videoSources.length, provider]);

  // 「最新」列表加载：仅用户偏好含「追新电影」时查；返回首页时同样需要重查（隐藏某类后立即剔除）
  const loadLatestMedia = useCallback(() => {
    if (!userUsageTypes.includes('NEW_MOVIES')) return;
    provider.listMedia({ type: 'MOVIE', page: 1, pageSize: 5, sort: 'latest' })
      .then((r) => setLatestMedia(r.items))
      .catch(() => {});
  }, [provider, userUsageTypes]);

  useEffect(() => {
    loadUserUsageTypes();
    loadFavorites();
    loadWatchHistory(1);
  }, []);

  // 每次回到首页时刷新列表：保证儿童模式开关后首页立即反映最新过滤结果
  const didInitFocusRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      loadUserUsageTypes();
      loadFavorites();
      loadWatchHistory(1);
      // 「最新」：首帧由上方挂载 effect 负责，仅返回本页时重查（播放页隐藏某类后首页立即剔除）
      if (didInitFocusRef.current) loadLatestMedia();
      else didInitFocusRef.current = true;
    }, [loadUserUsageTypes, loadFavorites, loadWatchHistory, loadLatestMedia]),
  );

  useEffect(() => {
    loadLatestMedia();
  }, [loadLatestMedia]);

  // 云同步完成后刷新首页收藏/观看历史/我的追剧（启动同步晚于页面挂载完成）
  useEffect(() => {
    if (lastSyncAt == null) return;
    loadFavorites();
    loadWatchHistory(1);
  }, [lastSyncAt, loadFavorites, loadWatchHistory]);

  useEffect(() => {
    if (favorites.length === 0) { setFavMediaList([]); return; }
    let cancelled = false;
    Promise.all(
      favorites.slice(0, 10).map(f => provider.getMediaById(f.mediaId).catch(() => null))
    ).then(list => {
      if (!cancelled) setFavMediaList(list.filter(Boolean) as Media[]);
    });
    return () => { cancelled = true; };
  }, [favorites, provider]);

  useEffect(() => {
    if (watchHistory.length === 0) { setHistoryMediaList([]); return; }
    let cancelled = false;
    Promise.all(
      watchHistory.slice(0, 10).map(h => provider.getMediaById(h.mediaId).catch(() => null))
    ).then(list => {
      if (!cancelled) setHistoryMediaList(list.filter(Boolean) as Media[]);
    });
    return () => { cancelled = true; };
  }, [watchHistory, provider]);

  // 云同步：本机未采集的云端记录（提示去搜索采集，不伪造本地条目）
  useEffect(() => {
    let alive = true;
    peekSyncService()
      ?.listStubs()
      .then((items) => {
        if (alive) setCloudStubs(items);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [lastSyncAt]);

  useEffect(() => {
    const tvList = historyMediaList.filter((m) => m.type === 'TV' || m.type === 'VARIETY');
    if (tvList.length === 0) { setWatchedHistoryMap({}); setEpisodeTotalMap({}); setSourceTotalMap({}); setEpisodeMap({}); return; }
    let cancelled = false;
    Promise.all(
      tvList.map(async (m) => {
        const history = await provider.getAllWatchHistoryByMediaId(m.id).catch(() => [] as WatchHistory[]);
        let total: number | undefined;
        const sourceCounts: Record<string, number> = {};
        const eps = await provider.getEpisodesByMediaId(m.id).catch(() => [] as Episode[]);
        const seenBySource: Record<string, Set<string>> = {};
        for (const e of eps) {
          if (!e.sourceId) continue;
          (seenBySource[e.sourceId] ??= new Set()).add(`${e.seasonNumber}:${e.episodeNumber}`);
        }
        for (const [sid, set] of Object.entries(seenBySource)) sourceCounts[sid] = set.size;
        if (m.totalEpisodes == null && m.currentEpisodes == null) {
          total = new Set(eps.map((e) => `${e.seasonNumber}:${e.episodeNumber}`)).size;
        }
        return { id: m.id, history, total, sourceCounts } as const;
      })
    ).then(async (list) => {
      if (cancelled) return;
      setWatchedHistoryMap(Object.fromEntries(list.map((i) => [i.id, i.history])));
      setEpisodeTotalMap(Object.fromEntries(list.filter((i) => i.total != null).map((i) => [i.id, i.total as number])));
      setSourceTotalMap(Object.fromEntries(list.map((i) => [i.id, i.sourceCounts])));
      const allEpIds = [...new Set(list.flatMap((i) => i.history.map((wh) => wh.episodeId).filter(Boolean)))] as number[];
      const epEntries = await Promise.all(allEpIds.map((id) => provider.getEpisodeById(id).catch(() => null)));
      if (cancelled) return;
      const map: Record<string, Episode> = {};
      epEntries.forEach((ep) => { if (ep) map[ep.id] = ep; });
      setEpisodeMap(map);
    });
    return () => { cancelled = true; };
  }, [historyMediaList, provider]);

  const handleQuickPreview = useCallback(() => {
    const kw = quickKeyword.trim();
    if (!kw) return;
    navigation.push('KeywordCollect', { keyword: kw, relaxYear });
  }, [quickKeyword, relaxYear, navigation]);

  const handleMobileCollectLatest = useCallback(async () => {
    await collectLatest();
    loadLatestMedia();
  }, [collectLatest, loadLatestMedia]);

  const maybeShowDeleteHint = useCallback(async () => {
    if (hintVisible) return;
    try {
      const raw = await AsyncStorage.getItem(HINT_SHOW_KEY);
      const count = raw ? parseInt(raw, 10) || 0 : 0;
      if (count >= HINT_MAX_SHOWS) return;
      setHintVisible(true);
    } catch {
      // 忽略读取失败
    }
  }, [hintVisible]);

  const splashGone = useMemo(() => getSplashStore().getState().phase === 'done', [splashPhase]);

  useEffect(() => {
    if (splashGone && watchHistory.length > 0) maybeShowDeleteHint();
    else setHintVisible(false);
  }, [splashGone, watchHistory.length, maybeShowDeleteHint]);

  useFocusEffect(
    useCallback(() => {
      if (splashGone && watchHistory.length > 0) maybeShowDeleteHint();
    }, [splashGone, watchHistory.length, maybeShowDeleteHint]),
  );

  const renderSearchFirstCard = () => (
    <View style={[styles.usageCard, styles.searchFirstCard]}>
      <View style={styles.titleRow}>
        <Sparkles size={18} color={colors.text} />
        <Text style={styles.usageCardTitle}>快速搜索采集</Text>
      </View>
      <Text style={styles.usageCardDesc}>输入关键词搜索并一键采集你想看的视频</Text>
      <View style={styles.quickSearchRow}>
        <Input
          style={{ flex: 1 }}
          placeholder="输入电影/电视剧名称..."
          value={quickKeyword}
          onChangeText={setQuickKeyword}
          onSubmitEditing={handleQuickPreview}
        />
        <Button variant="primary" size="sm" onPress={handleQuickPreview}>
          搜索采集
        </Button>
      </View>
      <View style={styles.optionRow}>
        <View style={styles.switchRow}>
          <Switch
            value={relaxYear}
            onValueChange={setRelaxYear}
            trackColor={{ false: colors.swiftTrack, true: colors.swiftActiveTrack }}
            thumbColor={colors.swiftThumb}
          />
          <Text style={styles.switchLabel}>不限年份</Text>
        </View>
      </View>
    </View>
  );

  const renderNewMoviesCard = () => (
    <View style={styles.usageCard}>
      <View style={styles.cardHeader}>
        <View style={styles.titleRow}>
          <Film size={18} color={colors.text} />
          <Text style={styles.usageCardTitle}>追新电影</Text>
        </View>
        <Button variant="secondary" size="sm" onPress={handleMobileCollectLatest} loading={storeLoading} disabled={storeLoading}>
          {storeLoading ? '采集中' : '增量采集'}
        </Button>
      </View>
      {latestMedia.length > 0 && (
        <>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {latestMedia.map((m) => (
                <MediaCard
                  key={m.id}
                  media={m}
                  compact
                  onPress={() => openMediaPlay(navigation, m)}
                />
            ))}
          </ScrollView>
        </>
      )}
    </View>
  );

  const renderTvSeriesCard = () => {
    const tvWatchHistory = watchHistory.filter((h) => {
      const media = historyMediaList.find((m) => m.id === h.mediaId);
      return media && (media.type === 'TV' || media.type === 'VARIETY');
    });
    return (
      <View style={styles.usageCard}>
        <View style={styles.cardHeader}>
          <View style={styles.titleRow}>
            <Tv size={18} color={colors.text} />
            <Text style={styles.usageCardTitle}>我的追剧</Text>
            {hintVisible && (
              <DeleteHintBubble onDone={handleHintDone} />
            )}
          </View>
          <Button variant="secondary" size="sm" onPress={handleMobileCollectLatest} loading={storeLoading} disabled={storeLoading}>
            {storeLoading ? '采集中' : '增量采集'}
          </Button>
        </View>
        {tvWatchHistory.length === 0 ? (
          <Text style={styles.usageCardDesc}>暂无追剧记录，观看电视剧或综艺后会显示在这里</Text>
        ) : (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {tvWatchHistory.slice(0, 10).map((h) => {
              const media = historyMediaList.find((m) => m.id === h.mediaId);
              if (!media) return null;
              const history = watchedHistoryMap[media.id] ?? [];
              let recentSourceId: string | null = null;
              for (const wh of history) {
                if (wh.episodeId) {
                  const e = episodeMap[wh.episodeId];
                  if (e?.sourceId) { recentSourceId = e.sourceId; break; }
                }
              }
              const sourceCount = recentSourceId ? (sourceTotalMap[media.id]?.[recentSourceId] ?? 0) : 0;
              const recentWh = history[0];
              const recentEp = recentWh?.episodeId ? episodeMap[recentWh.episodeId] : undefined;
              const watchedCount = recentEp ? recentEp.episodeNumber : 0;
              const totalCount = sourceCount > 0 ? sourceCount : (media.totalEpisodes ?? media.currentEpisodes ?? episodeTotalMap[media.id] ?? 0);
              const progressPct = totalCount > 0
                ? Math.min(Math.round((watchedCount / totalCount) * 100), 100)
                : (h.duration > 0 ? Math.min(Math.round((h.progress / h.duration) * 100), 100) : 0);
              const ep = h.episodeId ? episodeMap[h.episodeId] : null;
              const epLabel = ep ? (ep.title || `第${ep.episodeNumber}集`) : null;
              return (
                <TvPosterCard
                  key={h.id}
                  media={media}
                  epLabel={epLabel}
                  progressPct={progressPct}
                  editing={editMode}
                  onPress={() => openMediaPlay(navigation, media)}
                  onLongPress={() => setEditMode(true)}
                  onDelete={() => removeHistoryItem(media.id)}
                />
              );
            })}
          </ScrollView>
        )}
      </View>
    );
  };

  const renderHistoryCard = () => (
    <View style={styles.usageCard}>
      <View style={styles.cardHeader}>
        <View style={styles.titleRow}>
          <Clock size={18} color={colors.text} />
          <Text style={styles.usageCardTitle}>观看历史 ({watchHistoryCount})</Text>
          {hintVisible && (
            <DeleteHintBubble onDone={handleHintDone} />
          )}
        </View>
      </View>
      {watchHistory.length === 0 ? (
        <Text style={styles.emptyCardText}>暂无观看历史</Text>
      ) : (
        <>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {historyMediaList.map(m => (
            <MediaCard
              key={m.id}
              media={m}
              compact
              editing={editMode}
              onLongPress={() => setEditMode(true)}
              onDelete={() => removeHistoryItem(m.id)}
              onPress={() => openMediaPlay(navigation, m)}
            />
          ))}
        </ScrollView>
        {cloudStubs.filter((i) => i.kind !== 'favorite').length > 0 && (
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() =>
              navigation.navigate('Search', {
                keyword: cloudStubs.find((i) => i.kind !== 'favorite')?.title || '',
              })
            }
          >
            <Text style={styles.cloudStubHint}>
              云端还有 {cloudStubs.filter((i) => i.kind !== 'favorite').length} 条未采集的观看记录 · 去搜索
            </Text>
          </TouchableOpacity>
        )}
        </>
      )}
    </View>
  );

  const renderFavoritesCard = () => (
    <View style={styles.usageCard}>
      <View style={styles.cardHeader}>
        <View style={styles.titleRow}>
          <Heart size={18} color={colors.text} />
          <Text style={styles.usageCardTitle}>我的收藏 ({favorites.length})</Text>
        </View>
      </View>
      {favMediaList.length === 0 ? (
        <Text style={styles.emptyCardText}>暂无收藏</Text>
      ) : (
        <>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {favMediaList.map(m => (
              <MediaCard
                key={m.id}
                media={m}
                compact
                onPress={() => openMediaPlay(navigation, m)}
              />
          ))}
        </ScrollView>
        {cloudStubs.filter((i) => i.kind === 'favorite').length > 0 && (
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() =>
              navigation.navigate('Search', {
                keyword: cloudStubs.find((i) => i.kind === 'favorite')?.title || '',
              })
            }
          >
            <Text style={styles.cloudStubHint}>
              云端还有 {cloudStubs.filter((i) => i.kind === 'favorite').length} 条未采集的收藏 · 去搜索
            </Text>
          </TouchableOpacity>
        )}
        </>
      )}
    </View>
  );

  const styles = useMemo(() => StyleSheet.create({
    container: {
      flex: 1,
    },
    scrollContent: {
      paddingBottom: 20,
    },
    fixedHeader: {
      zIndex: 10,
    },
    usageCard: {
      marginHorizontal: 15,
      marginTop: 16,
      backgroundColor: cardBg,
      borderRadius: radius.lg,
      padding: 14,
    },
    searchFirstCard: {
      marginTop: 0,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    usageCardTitle: {
      fontSize: s(16),
      fontWeight: '700',
      color: colors.text,
    },
    usageCardDesc: {
      fontSize: s(12),
      color: colors.mutedForeground,
      marginBottom: 10,
    },
    cardHint: {
      fontSize: s(11),
      color: colors.mutedForeground,
      marginBottom: 8,
    },
    hintBubble: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: hexToRgba(colors.mutedForeground, 0.12),
      borderRadius: radius.full,
      paddingHorizontal: 8,
      paddingVertical: 3,
      marginLeft: 4,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: hexToRgba(colors.mutedForeground, 0.35),
    },
    hintBubbleText: {
      fontSize: s(10),
      color: colors.mutedForeground,
      fontWeight: '500',
    },
    cardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 12,
    },
    emptyCardText: {
      fontSize: s(13),
      color: colors.mutedForeground,
      textAlign: 'center',
      paddingVertical: 16,
    },
    cloudStubHint: {
      fontSize: s(12),
      color: colors.textSecondary,
      paddingTop: 10,
    },
    quickSearchRow: {
      flexDirection: 'row',
      gap: 8,
    },
    optionRow: {
      flexDirection: 'row',
      gap: 16,
      marginTop: 10,
    },
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    switchLabel: {
      fontSize: s(13),
      color: colors.mutedForeground,
    },
    doneButton: {
      position: 'absolute',
      right: 15,
      zIndex: 20,
      paddingVertical: 6,
      paddingHorizontal: 14,
      borderRadius: radius.full,
      backgroundColor: colors.buttonPrimaryBg,
      alignItems: 'center',
      justifyContent: 'center',
    },
    doneButtonText: {
      fontSize: s(13),
      fontWeight: '600',
      color: colors.buttonPrimaryText,
    },
    progressBar: {
      height: 4,
      backgroundColor: colors.trackBg,
      borderRadius: radius.progress,
      overflow: 'hidden',
      marginTop: 4,
    },
    progressFill: {
      height: '100%',
      backgroundColor: colors.mutedForeground,
      borderRadius: radius.progress,
    },
    sourceGuideOverlay: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.8)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: 30,
    },
    sourceGuideContainer: {
      width: '100%',
      backgroundColor: colors.background,
      borderRadius: radius.xl,
      padding: 24,
    },
    sourceGuideTitle: {
      fontSize: s(20),
      fontWeight: 'bold',
      color: colors.text,
      textAlign: 'center',
      marginBottom: 8,
    },
    sourceGuideSubtitle: {
      fontSize: s(13),
      color: colors.mutedForeground,
      textAlign: 'center',
      marginBottom: 20,
      lineHeight: 18,
    },
    sourceGuideBtnRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      marginTop: 6,
    },
    sourceGuideRightBtns: {
      flexDirection: 'row',
      gap: 10,
    },
    sourceGuideLaterText: {
      fontSize: s(14),
      color: colors.mutedForeground,
      paddingVertical: 10,
      paddingHorizontal: 4,
    },
  }), [colors, cardOpacity, cardBg, surfaceBg, s]);

  const [bgImageUrl, setBgImageUrl] = useState<string | null>(null);

  useEffect(() => {
    const first = latestMedia[0];
    if (!first?.posterUrl) {
      setBgImageUrl(null);
      return;
    }
    setBgImageUrl(first.posterUrl);
  }, [latestMedia]);

  const tabsHidden = useRef(new Animated.Value(0)).current;
  const prevScrollY = useRef(0);

  const handleScroll = useCallback((event: any) => {
    const currentY = event.nativeEvent.contentOffset.y;
    const dy = currentY - prevScrollY.current;
    if (dy > 30 && currentY > 40) {
      Animated.timing(tabsHidden, { toValue: 1, duration: 150, useNativeDriver: false }).start();
    } else if (dy < -10) {
      Animated.timing(tabsHidden, { toValue: 0, duration: 150, useNativeDriver: false }).start();
    }
    prevScrollY.current = currentY;
  }, [tabsHidden]);

  return (
    <BlurredBackground imageUrl={bgImageUrl}>
    <View style={styles.container}>
      <View style={styles.fixedHeader}>
        <CategoryHeader activeType="首页" tabsHiddenAnim={tabsHidden} />
        <KidLockBanner onUnlocked={() => { loadFavorites(); loadWatchHistory(1); }} />
        {editMode && (
          <TouchableOpacity
            style={[styles.doneButton, { top: insets.top + 8 }]}
            onPress={() => setEditMode(false)}
          >
            <Text style={styles.doneButtonText}>完成</Text>
          </TouchableOpacity>
        )}
      </View>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        onScroll={handleScroll}
        scrollEventThrottle={16}
      >

        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => navigation.navigate('Rankings')}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            marginHorizontal: 15,
            marginTop: 14,
            padding: 14,
            borderRadius: radius.lg,
            backgroundColor: hexToRgba(colors.card, cardOpacity / 100),
          }}
        >
          <View
            style={{
              width: 42,
              height: 42,
              borderRadius: 21,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: hexToRgba(colors.warning, 0.16),
            }}
          >
            <Trophy size={20} color={colors.warning} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: s(15), fontWeight: '600', color: colors.text }}>
              颁奖季 · 年度榜单
            </Text>
            <Text style={{ fontSize: s(11), color: colors.textSecondary, marginTop: 3 }} numberOfLines={1}>
              豆瓣年度 / 奥斯卡 / 金球 / 戛纳 / 金马 / 白玉兰：先看本地能不能播
            </Text>
          </View>
          <ChevronRight size={18} color={colors.mutedForeground} />
        </TouchableOpacity>

        {userUsageTypes.includes('SEARCH_FIRST') && renderSearchFirstCard()}
        {userUsageTypes.includes('NEW_MOVIES') && renderNewMoviesCard()}
        {userUsageTypes.includes('TV_SERIES') && renderTvSeriesCard()}
        {renderHistoryCard()}
        {renderFavoritesCard()}
      </ScrollView>
      {privacyAgreed && (
        <UsageGuideModal
          onDismissed={() => {
            setUsageGuideDone(true);
          }}
        />
      )}
      {privacyAgreed && (
        <CollectGuideModal
          visible={collectGuideVisible}
          onClose={() => setCollectGuideVisible(false)}
        />
      )}
      <Modal
        visible={sourceGuideVisible && privacyAgreed}
        transparent
        animationType="fade"
        onRequestClose={closeSourceGuide}
      >
        <Pressable style={styles.sourceGuideOverlay} onPress={closeSourceGuide}>
          <Pressable style={styles.sourceGuideContainer} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.sourceGuideTitle}>添加视频源</Text>
            <Text style={styles.sourceGuideSubtitle}>还没有视频源，使用 AI 智能导入可以快速添加</Text>
            <View style={styles.sourceGuideBtnRow}>
              <TouchableOpacity onPress={closeSourceGuide}>
                <Text style={styles.sourceGuideLaterText}>下次再说</Text>
              </TouchableOpacity>
              <View style={styles.sourceGuideRightBtns}>
                <Button variant="secondary" size="md" onPress={handleSourceGuideManualAdd}>
                  手动添加
                </Button>
                <Button variant="primary" size="md" onPress={handleSourceGuideAiImport}>
                  AI 导入
                </Button>
              </View>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
    </BlurredBackground>
  );
}
