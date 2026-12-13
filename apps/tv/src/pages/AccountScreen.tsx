import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  useScaledFontSize,
  useThemeColors,
  useThemeStore,
  hexToRgba,
} from '@openreel/expo-ui';
import { Crown, LogOut, Monitor, QrCode, UserRound } from 'lucide-react-native';
import { getAccountStore, getSyncStore, peekSyncService, type DeviceCodeChallenge } from '@openreel/core';

import { TVPageHeader } from '../components/TVPageHeader';
import { TVFocusable } from '../focus/TVFocusable';
import { focusRegistry } from '../focus/registry';
import { QRCodeView } from '../components/QRCodeView';
import { showTVToast } from '../components/TVToast';
import { TV_LAYOUT, tv } from '../theme/tokens';
import { accountClient } from '../cloud';

const useAccount = getAccountStore();

function formatTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * TV 账号与会员页。
 *
 * 电视端没有可用键盘，因此**不提供邮箱密码登录**，只能「手机扫码授权」：
 * 电视展示 8 位设备码 + 二维码 → 手机扫码打开授权页并确认 → 电视自动拿到登录态。
 */
export function AccountScreen() {
  const colors = useThemeColors();
  const scale = useScaledFontSize();
  const cardOpacity = useThemeStore((s) => s.cardOpacity);
  const cardBg = hexToRgba(colors.card, cardOpacity / 100);

  const phase = useAccount((s) => s.phase);
  const user = useAccount((s) => s.user);
  const membership = useAccount((s) => s.membership);
  const devices = useAccount((s) => s.devices);
  const deviceLimits = useAccount((s) => s.deviceLimits);
  const busy = useAccount((s) => s.busy);
  const error = useAccount((s) => s.error);
  const bootstrap = useAccount((s) => s.bootstrap);
  const logout = useAccount((s) => s.logout);
  const clearError = useAccount((s) => s.clearError);

  // P4 云同步状态（只读展示 + 立即同步）
  const syncStore = getSyncStore();
  const syncEnabled = syncStore((s) => s.enabled);
  const syncRunning = syncStore((s) => s.running);
  const syncPending = syncStore((s) => s.pending);
  const syncLastAt = syncStore((s) => s.lastSyncAt);
  const syncBaseline = syncStore((s) => s.baseline);
  const syncBlocked = syncStore((s) => s.blocked);
  const syncLastError = syncStore((s) => s.lastError);
  const syncStatusText = syncBlocked === 'membership'
    ? '会员已到期，同步已暂停（本地数据不受影响）'
    : syncBlocked === 'auth'
      ? '设备已被移出或登录已过期，请重新登录'
      : syncBaseline === 'needed'
        ? '等待选择初始化方向（请在手机或桌面端完成）'
        : !syncEnabled
          ? '未开启'
          : syncLastError
            ? `自动同步失败：${syncLastError}（可点下方按钮手动重试）`
            : syncPending > 0
              ? `已开启 · 有 ${syncPending} 项待上传`
              : `已开启 · 上次同步 ${syncLastAt ? formatTime(new Date(syncLastAt).toISOString()) : '尚未同步'}`;

  const [challenge, setChallenge] = useState<DeviceCodeChallenge | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [requesting, setRequesting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [logoutOpen, setLogoutOpen] = useState(false);

  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const countTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const challengedRef = useRef<string | null>(null);

  const stopTimers = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
    if (countTimer.current) {
      clearInterval(countTimer.current);
      countTimer.current = null;
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    const t = setTimeout(() => focusRegistry.requestInitialFocus('account-back'), 120);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => stopTimers, [stopTimers]);

  const resetCode = useCallback(() => {
    stopTimers();
    challengedRef.current = null;
    setChallenge(null);
    setRemaining(0);
  }, [stopTimers]);

  const startLogin = useCallback(async () => {
    clearError();
    setLocalError(null);
    setRequesting(true);
    resetCode();
    try {
      const next = await accountClient.createDeviceCode();
      setChallenge(next);
      setRemaining(next.expiresIn);
      challengedRef.current = next.code;

      countTimer.current = setInterval(() => {
        setRemaining((v) => {
          if (v <= 1) {
            stopTimers();
            return 0;
          }
          return v - 1;
        });
      }, 1000);

      pollTimer.current = setInterval(async () => {
        const code = challengedRef.current;
        if (!code) return;
        try {
          const res = await accountClient.getDeviceCodeStatus(code);
          if (res.status === 'approved' || res.status === 'consumed') {
            stopTimers();
            challengedRef.current = null;
            setChallenge(null);
            await bootstrap(true);
            showTVToast('登录成功', 'success');
          } else if (res.status === 'expired') {
            stopTimers();
            challengedRef.current = null;
            setChallenge(null);
            setLocalError('设备码已过期，请重新获取');
          }
        } catch {
          // 轮询期间偶发网络失败不打断，等下一轮
        }
      }, Math.max(2, next.interval) * 1000);
    } catch (err) {
      setLocalError((err as Error)?.message || '获取设备码失败，请检查网络');
    } finally {
      setRequesting(false);
    }
  }, [bootstrap, clearError, resetCode, stopTimers]);

  const handleLogout = useCallback(async () => {
    // 先把未推送的本地改动送上去，再退出（网络失败不阻塞退出）
    try {
      await peekSyncService()?.flushBeforeLogout();
    } catch {}
    await logout();
    resetCode();
    setLogoutOpen(false);
    showTVToast('已退出登录', 'info');
  }, [logout, resetCode]);

  const confirmLogout = useCallback(() => {
    void handleLogout();
  }, [handleLogout]);

  const memberActive = membership?.active ?? false;
  const limit = memberActive ? deviceLimits.member : deviceLimits.free;
  const membershipLabel = !membership
    ? '未登录'
    : !membership.active
      ? '未开通'
      : membership.plan === 'trial'
        ? '试用中'
        : '会员';

  const actionButton = (
    id: string,
    label: string,
    onPress: () => void,
    disabled = false
  ) => (
    <TVFocusable
      id={id}
      onPress={onPress}
      disabled={disabled}
      style={[
        styles.button,
        {
          backgroundColor: hexToRgba(colors.surface, cardOpacity / 100),
          borderColor: colors.border,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Text style={{ color: colors.foreground, fontSize: scale(18), fontWeight: '600' }}>
        {label}
      </Text>
    </TVFocusable>
  );

  return (
    <View style={[styles.container, { backgroundColor: 'transparent' }]}>
      <TVPageHeader title="账号与会员" backId="account-back" />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingHorizontal: TV_LAYOUT.paddingX }]}
        showsVerticalScrollIndicator={false}
      >
        {phase === 'unknown' && (
          <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
            <Text style={{ color: colors.textSecondary, fontSize: scale(17) }}>
              正在检查登录状态…
            </Text>
            {!!error && (
              <Text style={{ color: colors.error, fontSize: scale(15), marginTop: tv(10) }}>
                {error}
              </Text>
            )}
            <View style={styles.buttonRow}>
              {actionButton('account-retry', '重试', () => void bootstrap(true), busy)}
            </View>
          </View>
        )}

        {/* ============ 未登录：扫码登录 ============ */}
        {phase === 'anonymous' && (
          <>
            <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <QrCode size={tv(22)} color={colors.mutedForeground} />
                <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>
                  手机扫码登录
                </Text>
              </View>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
                电视不方便输入邮箱密码：用手机扫下方二维码，或在手机上打开授权地址并输入设备码，
                确认后电视会自动登录。
              </Text>

              {!challenge && (
                <View style={styles.buttonRow}>
                  {actionButton(
                    'account-scan',
                    requesting ? '正在获取设备码…' : '获取设备码',
                    startLogin,
                    requesting || busy
                  )}
                </View>
              )}

              {challenge && (
                <View style={styles.qrWrap}>
                  <QRCodeView value={challenge.approveUrl} size={tv(200)} />
                  <Text
                    style={[
                      styles.codeText,
                      { color: colors.foreground, fontSize: scale(34), letterSpacing: 3 },
                    ]}
                  >
                    {challenge.code}
                  </Text>
                  <Text style={{ color: colors.textSecondary, fontSize: scale(15) }}>
                    请用手机扫描二维码，或访问以下地址输入设备码
                  </Text>
                  <Text style={{ color: colors.foreground, fontSize: scale(15) }}>
                    openreel.openapp.asia/authorize
                  </Text>
                  <Text style={{ color: colors.mutedForeground, fontSize: scale(15) }}>
                    {remaining > 0 ? `设备码 ${remaining} 秒后失效` : '设备码已失效'}
                  </Text>
                  <View style={styles.buttonRow}>
                    {actionButton('account-refresh-code', '重新获取', startLogin, requesting)}
                  </View>
                </View>
              )}

              {!!localError && (
                <Text style={{ color: colors.error, fontSize: scale(15), marginTop: tv(10) }}>
                  {localError}
                </Text>
              )}
              {!!error && (
                <Text style={{ color: colors.error, fontSize: scale(15), marginTop: tv(10) }}>
                  {error}
                </Text>
              )}
            </View>

            <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <Crown size={tv(22)} color={colors.mutedForeground} />
                <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>
                  会员权益
                </Text>
              </View>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
                · 观看进度、收藏、隐藏分类与设置项在多设备间自动同步
              </Text>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
                · 会员最多 5 台设备，免费注册赠送 7 天试用（1 台设备）
              </Text>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
                · 未登录时电视端行为与以前完全一致，不会上传任何数据
              </Text>
            </View>
          </>
        )}

        {/* ============ 已登录 ============ */}
        {phase === 'signedIn' && (
          <>
            <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <UserRound size={tv(22)} color={colors.mutedForeground} />
                <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>
                  {user?.email ?? '已登录'}
                </Text>
              </View>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(16) }]}>
                注册于 {formatTime(user?.createdAt)}
              </Text>

              <View style={styles.kvRow}>
                <View style={styles.kvCell}>
                  <Text style={{ color: colors.textSecondary, fontSize: scale(15) }}>会员状态</Text>
                  <Text style={{ color: colors.foreground, fontSize: scale(17), marginTop: tv(4) }}>
                    {membershipLabel}
                    {memberActive ? ` · 至 ${formatTime(membership?.expiresAt)}` : ''}
                  </Text>
                </View>
                <View style={styles.kvCell}>
                  <Text style={{ color: colors.textSecondary, fontSize: scale(15) }}>已用设备</Text>
                  <Text style={{ color: colors.foreground, fontSize: scale(17), marginTop: tv(4) }}>
                    {devices.filter((d) => !d.revoked).length} / {limit} 台
                  </Text>
                </View>
              </View>

              {!memberActive && (
                <Text
                  style={{
                    color: colors.textSecondary,
                    fontSize: scale(15),
                    marginTop: tv(12),
                  }}
                >
                  {membership?.trialUsed
                    ? '试用已结束：请在手机端「账号与会员」兑换激活码后继续同步。'
                    : '当前账号未开通云同步：请在手机端「账号与会员」兑换激活码。'}
                </Text>
              )}
            </View>

            <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <Monitor size={tv(22)} color={colors.mutedForeground} />
                <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>
                  云同步
                </Text>
              </View>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(16) }]}>
                只同步收藏、观看进度、线路进度、不喜欢与隐藏分类；片库本体始终只在本机。
              </Text>
              <Text style={{ color: colors.foreground, fontSize: scale(16), marginTop: tv(12) }}>
                同步状态：{syncStatusText}
              </Text>
              <View style={styles.buttonRow}>
                {actionButton('account-sync-now', syncRunning ? '同步中…' : syncLastError ? '重试同步' : '立即同步', () => {
                  const svc = peekSyncService();
                  if (svc) void svc.syncNow();
                }, !syncEnabled || syncRunning)}
              </View>
            </View>

            <View style={[styles.card, { backgroundColor: cardBg, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <Monitor size={tv(22)} color={colors.mutedForeground} />
                <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>
                  本设备
                </Text>
              </View>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(16) }]}>
                电视端与手机、桌面共用同一账号；下线其它设备请到手机端「账号与会员 → 设备管理」。
              </Text>

              <View style={styles.buttonRow}>
                {actionButton('account-logout', '退出登录', () => setLogoutOpen(true), busy)}
              </View>
              <Text style={{ color: colors.mutedForeground, fontSize: scale(14), marginTop: tv(8) }}>
                退出只影响本台电视，云端数据与其它设备不受影响。
              </Text>
            </View>
          </>
        )}
      </ScrollView>

      {/* 登出确认：电视上不使用 Alert，改为二次确认行（沿用项目危险操作习惯） */}
      {phase === 'signedIn' && logoutOpen && (
        <View style={styles.confirmOverlay}>
          <View style={[styles.confirmBox, { backgroundColor: colors.background }]}>
            <Text style={{ color: colors.foreground, fontSize: scale(20), fontWeight: '700' }}>
              退出登录？
            </Text>
            <Text
              style={{
                color: colors.textSecondary,
                fontSize: scale(16),
                marginTop: tv(10),
                lineHeight: tv(24),
              }}
            >
              本台电视将停止同步；已同步的数据仍保留在云端，重新扫码登录即可恢复。
            </Text>
            <View style={styles.confirmButtons}>
              {actionButton('account-logout-cancel', '取消', () => setLogoutOpen(false))}
              {actionButton('account-logout-confirm', '退出', confirmLogout, busy)}
            </View>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  content: { paddingTop: tv(12), paddingBottom: tv(48), gap: tv(16) },
  card: {
    borderRadius: tv(12),
    borderWidth: 1,
    padding: tv(24),
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: tv(10), marginBottom: tv(12) },
  cardTitle: { fontWeight: '700' },
  para: { lineHeight: tv(26), marginBottom: tv(6) },
  buttonRow: { flexDirection: 'row', gap: tv(12), marginTop: tv(16) },
  button: {
    borderRadius: tv(10),
    borderWidth: 1,
    paddingHorizontal: tv(28),
    paddingVertical: tv(14),
    alignItems: 'center',
    justifyContent: 'center',
  },
  qrWrap: { alignItems: 'center', marginTop: tv(12), gap: tv(8) },
  codeText: { fontWeight: '700', marginTop: tv(4) },
  kvRow: { flexDirection: 'row', marginTop: tv(16) },
  kvCell: { flex: 1 },
  confirmOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmBox: {
    width: '60%',
    maxWidth: tv(760),
    borderRadius: tv(16),
    padding: tv(32),
  },
  confirmButtons: { flexDirection: 'row', gap: tv(16), marginTop: tv(24) },
});
