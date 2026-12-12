import React, { useEffect, useRef, useState } from 'react';
import { Appearance, AppState, useColorScheme } from 'react-native';
import { NavigationContainer, DefaultTheme, DarkTheme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { File, Paths } from 'expo-file-system';
import { getKidLockService } from './src/stores/kidLockStore';
import { SplashOverlay } from './src/components/SplashOverlay';
import { PrivacyPolicyConsentModal } from './src/components/PrivacyPolicyConsentModal';
import { SyncBaselineModal } from './src/components/SyncBaselineModal';
import { usePrivacyConsentStore } from './src/stores/privacyStore';
import PrivacyPolicyScreen from './src/pages/PrivacyPolicyScreen';

// 全局 JS 错误捕获：未捕获异常/未处理 rejection 写入本地 js_error.log（仅写日志，不改变行为）。
// 用于「播放页返回闪退」一类 JS fatal 的诊断留存；本地开发/线上排障时可取出该文件定位。
function setupJSErrorLog() {
  try {
    // 同步写（覆盖写最新一条），栈溢出等极端场景下异步 .then 可能来不及落盘
    const write = (tag: string, msg: string | null | undefined) => {
      try {
        const line = `[${new Date().toISOString()}] ${tag}: ${msg || 'no message'}\n`;
        const file = new File(Paths.cache, 'js_error.log');
        try { file.create({ overwrite: true }); } catch {}
        try { file.write(line); } catch {}
      } catch {}
    };
    write('BOOT', '启动，等待 JS 全局错误');
    const g = globalThis as any;
    const orig = g.ErrorUtils && g.ErrorUtils.getGlobalHandler && g.ErrorUtils.getGlobalHandler();
    if (g.ErrorUtils && g.ErrorUtils.setGlobalHandler) {
      g.ErrorUtils.setGlobalHandler((err: any, isFatal?: boolean) => {
        try {
          const stack = (err && err.stack) || (err && err.message) || '';
          write('FATAL' + (isFatal ? '(fatal)' : ''), stack);
        } catch {}
        if (orig) { try { orig(err, isFatal); } catch {} }
      });
    }
    if (g.HermesInternal && g.HermesInternal.enablePromiseRejectionTracker) {
      g.HermesInternal.enablePromiseRejectionTracker({
        onUnhandledRejection: (e: any) => { try { write('UNHANDLED_REJECTION', (e && (e.stack || e.message)) || String(e)); } catch {} },
        onRejected: (msg: string) => { try { write('REJECTED_FINAL', msg); } catch {} },
      });
    }
  } catch {}
}
setupJSErrorLog();

import { initApp, getStore } from './src/init';
import { initSyncService, getMobileSyncService } from './src/sync';
import { MigrationDiskError, type MigrationProgress } from './src/db/expoSqliteProvider';
import { useThemeStore } from './src/themes/store';
import { useThemeColors } from './src/themes/useThemeColors';
import HomeScreen from './src/pages/HomeScreen';
import SearchScreen from './src/pages/SearchScreen';
import KeywordCollectScreen from './src/pages/KeywordCollectScreen';
import RankingsScreen from './src/pages/RankingsScreen';
import RankingDetailScreen from './src/pages/RankingDetailScreen';
import PlayScreen from './src/pages/PlayScreen';
import SourceManagerScreen from './src/pages/SourceManagerScreen';
import TvSyncScreen from './src/pages/TvSyncScreen';
import AiSourceImportScreen from './src/pages/AiSourceImportScreen';
import CollectConfigScreen from './src/pages/CollectConfigScreen';
import AppearanceSettingsScreen from './src/pages/AppearanceSettingsScreen';
import UsagePreferencesScreen from './src/pages/UsagePreferencesScreen';
import RecommendationSettingsScreen from './src/pages/RecommendationSettingsScreen';
import TaskListScreen from './src/pages/TaskListScreen';
import HelpCenterScreen from './src/pages/HelpCenterScreen';
import AboutScreen from './src/pages/AboutScreen';
import AccountScreen from './src/pages/AccountScreen';
import LicenseScreen from './src/pages/LicenseScreen';
import UpdateScreen from './src/pages/UpdateScreen';
import CollectGuideScreen from './src/pages/CollectGuideScreen';
import VideoManagementScreen from './src/pages/VideoManagementScreen';
import TestCollectScreen from './src/pages/TestCollectScreen';
import KidLockScreen from './src/pages/KidLockScreen';
import MovieScreen from './src/pages/MovieScreen';
import TVScreen from './src/pages/TVScreen';
import VarietyScreen from './src/pages/VarietyScreen';
import AnimeScreen from './src/pages/AnimeScreen';
import DocumentaryScreen from './src/pages/DocumentaryScreen';
import Sidebar from './src/components/Sidebar';
import CollectProgressDialog from './src/components/CollectProgressDialog';
import Toast from './src/components/Toast';
import { ResourceOverlay } from './src/components/ResourceOverlay';
import { UpdateHint } from './src/components/UpdateHint';
import { fetchLatestRelease, compareVersions, getUpdateBadgeStore } from '@openreel/core';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

const Stack = createNativeStackNavigator();

function RootNavigator() {
  const colors = useThemeColors();
  const isLight = useThemeStore((s) => s.currentTheme === 'light');
  return (
    <>
      <StatusBar style={isLight ? 'dark' : 'light'} />
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
          animation: 'none',
        }}
      >
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Search" component={SearchScreen} options={{ animation: 'default' }} />
        <Stack.Screen name="KeywordCollect" component={KeywordCollectScreen} options={{ animation: 'default' }} />
        <Stack.Screen name="Rankings" component={RankingsScreen} options={{ animation: 'default' }} />
        <Stack.Screen name="RankingDetail" component={RankingDetailScreen} options={{ animation: 'default' }} />
        <Stack.Screen name="Movie" component={MovieScreen} />
        <Stack.Screen name="TV" component={TVScreen} />
        <Stack.Screen name="Variety" component={VarietyScreen} />
        <Stack.Screen name="Anime" component={AnimeScreen} />
        <Stack.Screen name="Documentary" component={DocumentaryScreen} />
        <Stack.Screen name="Play" component={PlayScreen} options={{ animation: 'default' }} />
        <Stack.Screen name="SourceManager" component={SourceManagerScreen} />
        <Stack.Screen name="TvSync" component={TvSyncScreen} />
        <Stack.Screen name="AiSourceImport" component={AiSourceImportScreen} />
        <Stack.Screen name="CollectConfig" component={CollectConfigScreen} />
        <Stack.Screen name="AppearanceSettings" component={AppearanceSettingsScreen} />
        <Stack.Screen name="Account" component={AccountScreen} />
        <Stack.Screen name="UsagePreferences" component={UsagePreferencesScreen} />
        <Stack.Screen name="RecommendationSettings" component={RecommendationSettingsScreen} />
        <Stack.Screen name="TaskList" component={TaskListScreen} />
        <Stack.Screen name="HelpCenter" component={HelpCenterScreen} />
        <Stack.Screen name="About" component={AboutScreen} />
        <Stack.Screen name="Update" component={UpdateScreen} />
        <Stack.Screen name="License" component={LicenseScreen} />
        <Stack.Screen name="CollectGuide" component={CollectGuideScreen} />
        <Stack.Screen name="VideoManagement" component={VideoManagementScreen} />
        <Stack.Screen name="TestCollect" component={TestCollectScreen} />
        <Stack.Screen name="KidLock" component={KidLockScreen} />
        <Stack.Screen name="PrivacyPolicy" component={PrivacyPolicyScreen} />
      </Stack.Navigator>
      <Sidebar />
      <UpdateHint />
      <CollectProgressDialog />
      {/* 全局轻提示：隐藏等操作返回来源页后仍需显示成功提示（播放页自身不挂 Toast） */}
      <Toast />
    </>
  );
}

export default function App() {
  const [ready, setReady] = useState(false);
  const routeRef = useRef('Home');
  // 主键 INTEGER 升级进度（百分比 + 阶段文案）：ready=false 期间全屏展示进度条
  const [migrationProgress, setMigrationProgress] = useState<MigrationProgress | null>(null);
  // 磁盘空间不足：渲染升级引导页（不执行迁移、不进入应用）
  const [diskBlocked, setDiskBlocked] = useState<MigrationDiskError | null>(null);
  const privacyAgreed = usePrivacyConsentStore((st) => st.agreed);
  const setPrivacyAgreed = usePrivacyConsentStore((st) => st.setAgreed);
  const refreshPrivacy = usePrivacyConsentStore((st) => st.refresh);
  const [viewingPrivacyPolicy, setViewingPrivacyPolicy] = useState(false);
  const navRef = useRef<any>(null);
  const initTheme = useThemeStore((s) => s.initTheme);
  const initColorMode = useThemeStore((s) => s.initColorMode);
  const setSystemColorScheme = useThemeStore((s) => s.setSystemColorScheme);
  const initBlurIntensity = useThemeStore((s) => s.initBlurIntensity);
  const initImageBlur = useThemeStore((s) => s.initImageBlur);
  const initImageScale = useThemeStore((s) => s.initImageScale);
  const initCardOpacity = useThemeStore((s) => s.initCardOpacity);
  const initFontSizeScale = useThemeStore((s) => s.initFontSizeScale);
  const themeName = useThemeStore((s) => s.currentTheme);
  const colorScheme = useColorScheme();

  useEffect(() => {
    if (colorScheme === 'dark' || colorScheme === 'light') {
      setSystemColorScheme(colorScheme);
    }
    const subscription = Appearance.addChangeListener(({ colorScheme: newScheme }) => {
      if (newScheme === 'dark' || newScheme === 'light') {
        setSystemColorScheme(newScheme);
      }
    });
    return () => subscription.remove();
  }, [setSystemColorScheme]);

  useEffect(() => {
    Promise.all([
      initApp({ onMigrationProgress: setMigrationProgress }),
      initTheme(),
      initColorMode(),
      initBlurIntensity(),
      initImageBlur(),
      initImageScale(),
      initCardOpacity(),
      initFontSizeScale(),
      refreshPrivacy(),
    ])
      .then(() => {
        setReady(true);
        // P4 云同步：已登录且会员有效时才真正发请求；未登录完全静默
        try {
          void initSyncService().start();
        } catch (err) {
          console.warn('[Sync] 启动同步失败:', (err as Error)?.message || err);
        }
      })
      .catch((err) => {
        console.error('初始化失败:', err);
        if (err instanceof MigrationDiskError) {
          setDiskBlocked(err);
          return;
        }
        setReady(true);
      });

    // 冷启动自动检查更新（仅 Android；失败静默）
    if (Platform.OS === 'android') {
      const currentVersion = Constants.expoConfig?.version ?? '';
      fetchLatestRelease()
        .then((release) => {
          if (currentVersion && compareVersions(release.version, currentVersion) > 0) {
            getUpdateBadgeStore().getState().setPendingUpdate(release.version);
          }
        })
        .catch(() => {
          // 静默忽略：网络异常/无 Release 不打扰用户
        });
    }
  }, []);

  useEffect(() => {
    // 启动静默检查：若词表升级或残留 NULL，自动全量重标（isBackfilled 幂等，无进度 UI）
    if (!ready) return;
    getKidLockService().backfillKidSafe().catch(() => {});
  }, [ready]);

  // P4 云同步：回到前台拉取+推送，退到后台只推送并暂停轮询
  useEffect(() => {
    if (!ready) return;
    const sub = AppState.addEventListener('change', (state) => {
      const sync = getMobileSyncService();
      if (!sync) return;
      if (state === 'active') {
        sync.setTimerPaused(false);
        void sync.onForeground(true);
      } else {
        sync.setTimerPaused(true);
        void sync.onBackground();
      }
    });
    return () => sub.remove();
  }, [ready]);  const navTheme = themeName === 'dark' ? DarkTheme : DefaultTheme;

  return (
    <SafeAreaProvider>
      {ready && (
        <NavigationContainer
          ref={navRef}
          theme={navTheme}
          onStateChange={(s) => {
            const r = s?.routes?.[s?.index ?? 0];
            if (r?.name) routeRef.current = r.name;
            if (r?.name !== 'PrivacyPolicy') setViewingPrivacyPolicy(false);
          }}
        >
          <RootNavigator />
        </NavigationContainer>
      )}
      {/* 欢迎页覆盖层（主应用渲染在其下层，首页数据后台加载）。升级进行中（未 ready）时全屏展示进度条/引导页 */}
      <SplashOverlay ready={ready} migrationProgress={migrationProgress} diskBlocked={diskBlocked} />
      {/* 安卓模拟器资源监控悬浮层（诊断用，右上角 x 可关） */}
      <ResourceOverlay routeRef={routeRef} />
      {ready && !diskBlocked && !privacyAgreed && !viewingPrivacyPolicy && (
        <PrivacyPolicyConsentModal
          visible
          onAgreed={() => setPrivacyAgreed(true)}
          onViewPolicy={() => {
            setViewingPrivacyPolicy(true);
            try {
              navRef.current?.navigate('PrivacyPolicy');
            } catch {}
          }}
        />
      )}
      {ready && !diskBlocked && privacyAgreed && <SyncBaselineModal />}
    </SafeAreaProvider>
  );
}
