import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { initApp, testCollect } from './init';
import { MigrationDiskError, type MigrationProgress } from './db/tauriSqlProvider';
import { Layout } from './components/Layout';
import { PipWindow } from './pip/PipWindow';
import { SplashOverlay } from './components/SplashOverlay';
import { MigrationOverlay } from './components/MigrationOverlay';

import { ContextMenu } from './components/ContextMenu';
import { ResourceOverlay } from './components/ResourceOverlay';
import { UpdateHint } from './components/UpdateHint';
import { ThemeProvider } from './themes/ThemeProvider';
import { FontSizeProvider } from './themes/FontSizeProvider';
import { ConfirmProvider } from './components/ConfirmProvider';
import HomePage from './pages/HomePage';
import MoviePage from './pages/MoviePage';
import TVPage from './pages/TVPage';
import VarietyPage from './pages/VarietyPage';
import AnimePage from './pages/AnimePage';
import DocumentaryPage from './pages/DocumentaryPage';
import RankingsPage from './pages/RankingsPage';
import RankingDetailPage from './pages/RankingDetailPage';
import SearchPage from './pages/SearchPage';
import SubtypePage from './pages/SubtypePage';
import PlayPage from './pages/PlayPage';
import FavoritesPage from './pages/FavoritesPage';
import HistoryPage from './pages/HistoryPage';
import SourceManagerPage from './pages/SourceManagerPage';
import TaskListPage from './pages/TaskListPage';
import SettingsPage from './pages/SettingsPage';
import AccountPage from './pages/AccountPage';
import CollectConfigPage from './pages/CollectConfigPage';
import CollectGuidePage from './pages/CollectGuidePage';
import AppearanceSettingsPage from './pages/AppearanceSettingsPage';
import UsagePreferencesPage from './pages/UsagePreferencesPage';
import RecommendationSettingsPage from './pages/RecommendationSettingsPage';
import KidLockPage from './pages/KidLockPage';
import VideoManagementPage from './pages/VideoManagementPage';
import TestCollectPage from './pages/TestCollectPage';
import HelpCenterPage from './pages/HelpCenterPage';
import AboutPage from './pages/AboutPage';
import PrivacyPolicyPage from './pages/PrivacyPolicyPage';
import { PrivacyPolicyConsentModal } from './components/PrivacyPolicyConsentModal';
import { SyncBaselineModal } from './components/SyncBaselineModal';
import { hasAgreedPrivacy } from './utils/privacyConsent';
import { initSyncService, getDesktopSyncService } from './sync';
import LicensePage from './pages/LicensePage';
import DbToolPage from './pages/DbToolPage';
import UpdatePage from './pages/UpdatePage';
import { check } from '@tauri-apps/plugin-updater';
import { getUpdateBadgeStore } from '@openreel/core';

const IS_WINDOWS = navigator.userAgent.includes('Windows');

interface AppProps {
  /** 本次页面加载是否为刷新（reload）。刷新属页面级操作，不播欢迎页。 */
  isReload?: boolean;
}

export default function App({ isReload = false }: AppProps) {
  const isPip =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('view') === 'pip';
  if (isPip) return <PipWindow />;
  return <MainApp isReload={isReload} />;
}

function MainApp({ isReload }: { isReload: boolean }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 主键 INTEGER 升级进行中：全屏占位，且初始化超时窗口放宽（迁移可能数分钟）
  const [migrating, setMigrating] = useState(false);
  // 迁移进度（百分比 + 阶段文案），渲染升级进度条
  const [migrationProgress, setMigrationProgress] = useState<MigrationProgress | null>(null);
  // 磁盘空间不足：渲染升级引导页（不执行迁移、不进入应用）
useEffect(() => {
    const id = setInterval(() => {
      if (window.location.pathname !== '/about/privacy') setViewingPrivacy(false);
    }, 200);
    return () => clearInterval(id);
  }, []);
  const [privacyAgreed, setPrivacyAgreed] = useState<boolean>(() => hasAgreedPrivacy());
  const [viewingPrivacy, setViewingPrivacy] = useState(false);
  const [viewingPrivacyPolicy, setViewingPrivacyPolicy] = useState(false);
  const [diskBlocked, setDiskBlocked] = useState<MigrationDiskError | null>(null);

  // P4 云同步：窗口可见性 / 前后台切换时拉取与推送。未登录时 service 内部直接返回。
  useEffect(() => {
    if (!ready) return;
    const sync = getDesktopSyncService();
    if (!sync) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        sync.setTimerPaused(false);
        void sync.onForeground(true);
      } else {
        sync.setTimerPaused(true);
        void sync.onBackground();
      }
    };
    const onFocus = () => {
      sync.setTimerPaused(false);
      void sync.onForeground(true);
    };
    const onBlur = () => {
      void sync.onBackground();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, [ready]);

  useEffect(() => {
    if (ready || error || diskBlocked) return;
    const timeoutId = setTimeout(() => {
      console.error('初始化超时');
      setError('初始化超时');
      setReady(true);
    }, migrating ? 30 * 60 * 1000 : 120000);

    // 静默初始化：不再显示「正在加载/数据库步骤」文字（冷启动由欢迎页覆盖层承接；
    // 刷新时为纯背景等待 init 完成）
    initApp(
      undefined,
      (running) => setMigrating(running),
      (p) => setMigrationProgress(p),
    )
      .then(() => {
        clearTimeout(timeoutId);
        console.log('初始化成功');
        setReady(true);
        setError(null);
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
        setError(err?.message || String(err));
        setReady(true);
      });

    // 冷启动自动检查更新（仅 Windows；失败静默，不阻塞启动）
    if (IS_WINDOWS) {
      check()
        .then((update) => {
          if (update) {
            getUpdateBadgeStore().getState().setPendingUpdate(update.version);
          }
        })
        .catch(() => {
          // 静默忽略：网络异常/无 Release 等情况不打扰用户
        });
    }

    return () => {
      clearTimeout(timeoutId);
    };
  }, [ready, error, migrating, diskBlocked]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center flex-col gap-2">
        <div className="text-destructive">初始化失败</div>
        <div className="text-muted-foreground text-sm">{error}</div>
      </div>
    );
  }

  return (
    <>
      <div className="h-full">
        {ready && (
          <ThemeProvider>
            <FontSizeProvider>
              <ConfirmProvider>
                <BrowserRouter>
                  <ContextMenu />
                  <UpdateHint />
                  <PrivacyPolicyConsentModal visible={ready && !privacyAgreed && !viewingPrivacy} onAgreed={() => { localStorage.setItem('openreel_privacy_agreed_v1','true'); setPrivacyAgreed(true); }} onViewPolicy={() => setViewingPrivacy(true)} />
                  {/* 云同步首次登录：本机与云端都有数据时二选一（隐私弹窗未同意前不弹） */}
                  {privacyAgreed && <SyncBaselineModal />}
                  {/* 资源监控浮窗：需在 Router 内取 useLocation 按页面归因；ready 门控使其不覆盖启动/迁移占位层 */}
                  <ResourceOverlay />
                  <Routes>
                    <Route element={<Layout />}>
                      <Route path="/" element={<HomePage />} />
                      <Route path="/movie" element={<MoviePage />} />
                      <Route path="/tv" element={<TVPage />} />
                      <Route path="/variety" element={<VarietyPage />} />
                      <Route path="/anime" element={<AnimePage />} />
                      <Route path="/documentary" element={<DocumentaryPage />} />
                      <Route path="/rankings" element={<RankingsPage />} />
                      <Route path="/rankings/:listId" element={<RankingDetailPage />} />
                      <Route path="/search" element={<SearchPage />} />
                      <Route path="/subtype/:type/:subType" element={<SubtypePage />} />
                      <Route path="/play/:episodeId" element={<PlayPage />} />
                      <Route path="/favorites" element={<FavoritesPage />} />
                      <Route path="/history" element={<HistoryPage />} />
                      <Route path="/sources" element={<SourceManagerPage />} />
                      <Route path="/tasks" element={<TaskListPage />} />
                      <Route path="/settings" element={<SettingsPage />} />
                      <Route path="/settings/account" element={<AccountPage />} />
                      <Route path="/settings/appearance" element={<AppearanceSettingsPage />} />
                      <Route path="/settings/preferences" element={<UsagePreferencesPage />} />
                      <Route path="/settings/recommendation" element={<RecommendationSettingsPage />} />
                      <Route path="/settings/kids" element={<KidLockPage />} />
                      <Route path="/settings/collect" element={<CollectConfigPage />} />
                      <Route path="/help/guide" element={<CollectGuidePage />} />
                      <Route path="/settings/video" element={<VideoManagementPage />} />
                      <Route path="/settings/update" element={<UpdatePage />} />
                      <Route path="/db-tool" element={<DbToolPage />} />
                      <Route path="/test-collect" element={<TestCollectPage />} />
                      <Route path="/help" element={<HelpCenterPage />} />
<Route path="/about" element={<AboutPage />} />
<Route path="/about/license" element={<LicensePage />} />
<Route path="/about/privacy" element={<PrivacyPolicyPage />} />
                      <Route path="*" element={<Navigate to="/" replace />} />
                    </Route>
                  </Routes>
                </BrowserRouter>
              </ConfirmProvider>
            </FontSizeProvider>
          </ThemeProvider>
        )}
      </div>
      {/* 欢迎页属于应用启动序列：刷新时（isReload）不重播 */}
      {!isReload && <SplashOverlay ready={ready} />}
      {/* 数据库升级/磁盘不足占位层不属于启动序列，刷新时同样显示 */}
      <MigrationOverlay migrating={migrating} migrationProgress={migrationProgress} diskBlocked={diskBlocked} />
    </>
  );
}