import { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Modal,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
} from 'react-native';
import {
  ArrowLeft,
  BadgeCheck,
  CheckCircle2,
  ChevronRight,
  Crown,
  Info,
  LogOut,
  Monitor,
  ShieldAlert,
  Ticket,
  Tv,
  UserRound,
} from 'lucide-react-native';
import { getAccountStore, peekSyncService } from '@openreel/core';
import { SyncStatusCard } from '../components/SyncStatusCard';
import { useThemeColors } from '../themes/useThemeColors';
import { useThemeStore } from '../themes/store';
import { useScaledFontSize } from '../themes/useScaledFontSize';
import { hexToRgba } from '../themes/colorUtils';
import { radius } from '../themes/radiusTokens';
import BlurredBackground from '../components/BlurredBackground';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { showToast } from '../components/Toast';
import '../cloud';

const useAccount = getAccountStore();

type FormTab = 'login' | 'register' | 'reset';

const TAB_LABEL: Record<FormTab, string> = {
  login: '登录',
  register: '注册',
  reset: '找回密码',
};

const PLATFORM_LABEL: Record<string, string> = {
  desktop: '桌面端',
  ios: 'iPhone',
  android: '安卓手机',
  tv: '电视',
  web: '网页',
  unknown: '未知设备',
};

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
 * 电视登录码规范化为 `ABCD-1234`。
 * 电视上显示的是带横线的形式，用户手输时可能漏掉横线或输小写，这里统一纠偏。
 */
function normalizeTvCode(raw: string): string {
  const compact = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (compact.length <= 4) return compact;
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}`;
}

interface Props {
  navigation: any;
}

export default function AccountScreen({ navigation }: Props) {
  const colors = useThemeColors();
  const cardOpacity = useThemeStore((st) => st.cardOpacity);
  const cardBg = hexToRgba(colors.card, cardOpacity / 100);
  const s = useScaledFontSize();

  const phase = useAccount((st) => st.phase);
  const user = useAccount((st) => st.user);
  const membership = useAccount((st) => st.membership);
  const devices = useAccount((st) => st.devices);
  const deviceLimits = useAccount((st) => st.deviceLimits);
  const busy = useAccount((st) => st.busy);
  const error = useAccount((st) => st.error);

  const bootstrap = useAccount((st) => st.bootstrap);
  const login = useAccount((st) => st.login);
  const register = useAccount((st) => st.register);
  const sendCode = useAccount((st) => st.sendCode);
  const resetPassword = useAccount((st) => st.resetPassword);
  const logout = useAccount((st) => st.logout);
  const redeem = useAccount((st) => st.redeem);
  const approveDeviceCode = useAccount((st) => st.approveDeviceCode);
  const revokeDevice = useAccount((st) => st.revokeDevice);
  const deleteAccount = useAccount((st) => st.deleteAccount);
  const clearError = useAccount((st) => st.clearError);

  const [tab, setTab] = useState<FormTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [hint, setHint] = useState<string | null>(null);

  const [redeemCode, setRedeemCode] = useState('');
  const [redeemResult, setRedeemResult] = useState<string | null>(null);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');

  const [tvOpen, setTvOpen] = useState(false);
  const [tvCode, setTvCode] = useState('');

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const memberActive = membership?.active ?? false;
  const limit = memberActive ? deviceLimits.member : deviceLimits.free;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: { flex: 1 },
        header: { paddingTop: 50, paddingHorizontal: 15, paddingBottom: 15 },
        headerRow: { flexDirection: 'row', alignItems: 'center' },
        title: {
          flex: 1,
          fontSize: s(18),
          fontWeight: 'bold',
          color: colors.text,
          textAlign: 'center',
        },
        placeholder: { width: 40 },
        content: { paddingHorizontal: 15, gap: 12, paddingTop: 4, paddingBottom: 40 },
        card: { backgroundColor: cardBg, borderRadius: radius.lg, padding: 16 },
        sectionTitle: {
          fontSize: s(15),
          fontWeight: '600',
          color: colors.text,
          marginBottom: 12,
        },
        sectionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
        tabs: { flexDirection: 'row', gap: 8, marginBottom: 16 },
        tab: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.md },
        tabText: { fontSize: s(14) },
        fieldLabel: { fontSize: s(13), color: colors.textSecondary, marginBottom: 6 },
        field: { marginBottom: 14 },
        codeRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
        hint: {
          flexDirection: 'row',
          alignItems: 'flex-start',
          gap: 6,
          marginTop: 10,
        },
        hintText: { flex: 1, fontSize: s(13), color: colors.textSecondary, lineHeight: 19 },
        errorText: { fontSize: s(13), color: colors.error, marginTop: 10, lineHeight: 19 },
        infoRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
        infoMain: { flex: 1 },
        email: { fontSize: s(16), fontWeight: '600', color: colors.text },
        sub: { fontSize: s(13), color: colors.textSecondary, marginTop: 4 },
        badge: {
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: radius.full,
          backgroundColor: memberActive ? hexToRgba(colors.success, 0.16) : colors.surface,
        },
        badgeText: {
          fontSize: s(12),
          fontWeight: '600',
          color: memberActive ? colors.success : colors.mutedForeground,
        },
        kvRow: { flexDirection: 'row', marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: colors.border },
        kvCell: { flex: 1 },
        kvLabel: { fontSize: s(12), color: colors.textSecondary, marginBottom: 4 },
        kvValue: { fontSize: s(14), color: colors.text, lineHeight: 20 },
        deviceRow: {
          flexDirection: 'row',
          alignItems: 'center',
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        },
        deviceMain: { flex: 1 },
        deviceNameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
        deviceName: { fontSize: s(15), color: colors.text },
        deviceMeta: { fontSize: s(12), color: colors.textSecondary, marginTop: 3 },
        currentTag: {
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: radius.full,
          backgroundColor: hexToRgba(colors.success, 0.16),
        },
        currentTagText: { fontSize: s(11), color: colors.success },
        entry: {
          flexDirection: 'row',
          alignItems: 'center',
          paddingVertical: 14,
        },
        entryText: { flex: 1, fontSize: s(15), color: colors.text },
        entryDesc: { fontSize: s(12), color: colors.textSecondary, marginTop: 3 },
        modalOverlay: {
          flex: 1,
          backgroundColor: 'rgba(0,0,0,0.8)',
          justifyContent: 'center',
          padding: 24,
        },
        modalContent: {
          backgroundColor: colors.background,
          borderRadius: radius.xl,
          padding: 20,
          gap: 12,
        },
        modalTitle: { fontSize: s(17), fontWeight: 'bold', color: colors.text },
        modalDesc: { fontSize: s(13), color: colors.textSecondary, lineHeight: 19 },
        modalButtons: { flexDirection: 'row', gap: 12, marginTop: 6 },
      }),
    [colors, cardBg, s, memberActive]
  );

  const membershipLabel = !membership
    ? '未登录'
    : !membership.active
      ? '未开通'
      : membership.plan === 'trial'
        ? '试用中'
        : '会员';

  const switchTab = (next: FormTab) => {
    clearError();
    setHint(null);
    setTab(next);
  };

  const handleSendCode = async () => {
    if (!email.trim()) {
      setHint('请先填写邮箱');
      return;
    }
    const ok = await sendCode(email.trim(), tab === 'reset' ? 'reset' : 'register');
    if (ok) {
      setCooldown(60);
      setHint('验证码已发送，请查收邮件（含垃圾箱）');
      showToast('验证码已发送', 'success');
    }
  };

  const handleSubmit = async () => {
    if (!email.trim()) {
      setHint('请填写邮箱');
      return;
    }
    if (password.length < 8) {
      setHint('密码至少 8 位');
      return;
    }
    if (tab !== 'login' && !/^\d{6}$/.test(code.trim())) {
      setHint('请填写 6 位邮箱验证码');
      return;
    }
    setHint(null);
    if (tab === 'login') {
      const ok = await login(email.trim(), password);
      if (ok) showToast('登录成功', 'success');
      return;
    }
    if (tab === 'register') {
      const ok = await register(email.trim(), password, code.trim());
      if (ok) {
        showToast('注册成功，已赠送 7 天试用', 'success');
        setPassword('');
        setCode('');
      }
      return;
    }
    const ok = await resetPassword(email.trim(), code.trim(), password);
    if (ok) {
      setTab('login');
      setPassword('');
      setCode('');
      setHint('密码已重置，请用新密码登录');
    }
  };

  const handleRedeem = async () => {
    setRedeemResult(null);
    const expiresAt = await redeem(redeemCode.trim());
    if (expiresAt) {
      setRedeemResult(`兑换成功，有效期至 ${formatTime(expiresAt)}`);
      setRedeemCode('');
      showToast('兑换成功', 'success');
    }
  };

  const handleLogout = async () => {
    // 先把未推送的本地改动送上去，再退出（网络失败不阻塞退出）
    try {
      await peekSyncService()?.flushBeforeLogout();
    } catch {}
    await logout();
    showToast('已退出登录', 'info');
  };

  const handleDelete = async () => {
    const ok = await deleteAccount(deletePassword);
    if (ok) {
      setDeleteOpen(false);
      setDeletePassword('');
      showToast('账号已注销', 'info');
    }
  };

  const handleApproveTv = async () => {
    const code = normalizeTvCode(tvCode);
    if (!/^[A-Z]{4}-\d{4}$/.test(code)) {
      showToast('请输入电视上显示的 8 位登录码', 'error');
      return;
    }
    const ok = await approveDeviceCode(code);
    if (ok) {
      setTvOpen(false);
      setTvCode('');
      showToast('已允许电视登录', 'success');
    }
  };

  return (
    <BlurredBackground imageUrl={null}>
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          style={styles.container}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ flexGrow: 1 }}
        >
          <View style={styles.header}>
            <View style={styles.headerRow}>
              <Button variant="icon" size="sm" onPress={() => navigation.goBack()}>
                <ArrowLeft size={20} color={colors.text} />
              </Button>
              <Text style={styles.title}>账号与会员</Text>
              <View style={styles.placeholder} />
            </View>
          </View>

          <View style={styles.content}>
            {phase === 'unknown' && (
              <View style={[styles.card, { alignItems: 'center', paddingVertical: 28 }]}>
                <ActivityIndicator color={colors.mutedForeground} />
                <Text style={[styles.sub, { marginTop: 10 }]}>正在检查登录状态…</Text>
                {!!error && (
                  <Text style={[styles.errorText, { textAlign: 'center' }]}>{error}</Text>
                )}
                {!!error && (
                  <View style={{ marginTop: 12 }}>
                    <Button
                      variant="secondary"
                      size="md"
                      disabled={busy}
                      onPress={() => void bootstrap(true)}
                    >
                      重试
                    </Button>
                  </View>
                )}
              </View>
            )}

            {/* ===== 未登录：登录 / 注册 / 找回 ===== */}
            {phase === 'anonymous' && (
              <View style={styles.card}>
                <View style={styles.tabs}>
                  {(Object.keys(TAB_LABEL) as FormTab[]).map((key) => {
                    const active = tab === key;
                    return (
                      <TouchableOpacity
                        key={key}
                        style={[
                          styles.tab,
                          { backgroundColor: active ? colors.hover : 'transparent' },
                        ]}
                        activeOpacity={0.7}
                        onPress={() => switchTab(key)}
                      >
                        <Text
                          style={[
                            styles.tabText,
                            { color: active ? colors.text : colors.textSecondary },
                          ]}
                        >
                          {TAB_LABEL[key]}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <View style={styles.field}>
                  <Text style={styles.fieldLabel}>邮箱</Text>
                  <Input
                    value={email}
                    onChangeText={setEmail}
                    placeholder="you@example.com"
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>

                {tab !== 'login' && (
                  <View style={styles.field}>
                    <Text style={styles.fieldLabel}>邮箱验证码</Text>
                    <View style={styles.codeRow}>
                      <View style={{ flex: 1 }}>
                        <Input
                          value={code}
                          onChangeText={setCode}
                          placeholder="6 位数字"
                          keyboardType="number-pad"
                          maxLength={6}
                        />
                      </View>
                      <Button
                        variant="secondary"
                        size="md"
                        disabled={busy || cooldown > 0}
                        onPress={handleSendCode}
                      >
                        {cooldown > 0 ? `${cooldown}s` : '获取验证码'}
                      </Button>
                    </View>
                  </View>
                )}

                <View style={styles.field}>
                  <Text style={styles.fieldLabel}>
                    {tab === 'reset' ? '新密码' : '密码'}
                  </Text>
                  <Input
                    value={password}
                    onChangeText={setPassword}
                    placeholder="至少 8 位"
                    secureTextEntry
                    autoCapitalize="none"
                  />
                </View>

                <Button
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={busy}
                  onPress={handleSubmit}
                >
                  {TAB_LABEL[tab]}
                </Button>

                {hint && (
                  <View style={styles.hint}>
                    <Info size={14} color={colors.textSecondary} />
                    <Text style={styles.hintText}>{hint}</Text>
                  </View>
                )}
                {!!error && <Text style={styles.errorText}>{error}</Text>}

                <Text style={[styles.hintText, { marginTop: 14 }]}>
                  登录后才会把收藏、观看进度与设置同步到其他设备。未登录时 App 行为与以前完全一致，
                  不会上传任何数据。
                </Text>
              </View>
            )}

            {/* ===== 已登录 ===== */}
            {phase === 'signedIn' && (
              <>
                <View style={styles.card}>
                  <View style={styles.infoRow}>
                    <UserRound size={20} color={colors.mutedForeground} />
                    <View style={styles.infoMain}>
                      <Text style={styles.email} numberOfLines={1}>
                        {user?.email}
                      </Text>
                      <Text style={styles.sub}>注册于 {formatTime(user?.createdAt)}</Text>
                    </View>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{membershipLabel}</Text>
                    </View>
                  </View>

                  <View style={styles.kvRow}>
                    <View style={styles.kvCell}>
                      <Text style={styles.kvLabel}>会员状态</Text>
                      <Text style={styles.kvValue}>
                        {memberActive ? `有效期至 ${formatTime(membership?.expiresAt)}` : '未开通云同步'}
                      </Text>
                    </View>
                    <View style={styles.kvCell}>
                      <Text style={styles.kvLabel}>已用设备</Text>
                      <Text style={styles.kvValue}>
                        {devices.filter((d) => !d.revoked).length} / {limit} 台
                      </Text>
                    </View>
                  </View>

                  {!memberActive && (
                    <View style={[styles.hint, { marginTop: 14 }]}>
                      <Info size={14} color={colors.textSecondary} />
                      <Text style={styles.hintText}>
                        {membership?.trialUsed
                          ? '试用已结束，兑换激活码后可继续在多台设备间同步。'
                          : '当前账号未开通云同步，兑换激活码即可开启。'}
                      </Text>
                    </View>
                  )}
                </View>

                <SyncStatusCard />

                {/* 兑换激活码 */}
                <View style={styles.card}>
                  <View style={styles.sectionRow}>
                    <Ticket size={16} color={colors.mutedForeground} />
                    <Text style={[styles.sectionTitle, { marginBottom: 0 }]}>兑换激活码</Text>
                  </View>
                  <View style={styles.codeRow}>
                    <View style={{ flex: 1 }}>
                      <Input
                        value={redeemCode}
                        onChangeText={(v) => setRedeemCode(v.toUpperCase())}
                        placeholder="OR-XXXX-XXXX-XXXX"
                        autoCapitalize="characters"
                        autoCorrect={false}
                      />
                    </View>
                    <Button
                      variant="primary"
                      size="md"
                      disabled={busy || !redeemCode.trim()}
                      onPress={handleRedeem}
                    >
                      兑换
                    </Button>
                  </View>
                  {redeemResult && (
                    <View style={styles.hint}>
                      <BadgeCheck size={14} color={colors.success} />
                      <Text style={[styles.hintText, { color: colors.success }]}>{redeemResult}</Text>
                    </View>
                  )}
                </View>

                {/* 电视登录 */}
                <View style={styles.card}>
                  <TouchableOpacity
                    style={[styles.entry, { paddingVertical: 4 }]}
                    activeOpacity={0.7}
                    onPress={() => {
                      clearError();
                      setTvOpen(true);
                    }}
                  >
                    <Tv size={18} color={colors.textSecondary} />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Text style={styles.entryText}>电视登录码</Text>
                      <Text style={styles.entryDesc}>
                        电视上显示登录码时，在这里输入以授权该电视
                      </Text>
                    </View>
                    <ChevronRight size={18} color={colors.mutedForeground} />
                  </TouchableOpacity>
                </View>

                {/* 设备管理 */}
                <View style={styles.card}>
                  <View style={styles.sectionRow}>
                    <Monitor size={16} color={colors.mutedForeground} />
                    <Text style={[styles.sectionTitle, { marginBottom: 0 }]}>设备管理</Text>
                  </View>
                  <Text style={[styles.hintText, { marginBottom: 6 }]}>
                    会员最多 {deviceLimits.member} 台，免费 {deviceLimits.free} 台
                  </Text>

                  {devices.length === 0 && (
                    <Text style={[styles.hintText, { paddingVertical: 8 }]}>暂无设备记录</Text>
                  )}
                  {devices.map((device) => {
                    const name =
                      device.name || PLATFORM_LABEL[device.platform || 'unknown'] || '未知设备';
                    return (
                      <View key={device.id} style={styles.deviceRow}>
                        <View style={styles.deviceMain}>
                          <View style={styles.deviceNameRow}>
                            <Text style={styles.deviceName}>{name}</Text>
                            {device.current && (
                              <View style={styles.currentTag}>
                                <Text style={styles.currentTagText}>本机</Text>
                              </View>
                            )}
                          </View>
                          <Text style={styles.deviceMeta}>
                            最近活跃 {formatTime(device.lastSeenAt)}
                          </Text>
                        </View>
                        {!device.current && !device.revoked && (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onPress={() => revokeDevice(device.id)}
                          >
                            下线
                          </Button>
                        )}
                      </View>
                    );
                  })}
                </View>

                {/* 账号操作 */}
                <View style={styles.card}>
                  <View style={styles.sectionRow}>
                    <ShieldAlert size={16} color={colors.mutedForeground} />
                    <Text style={[styles.sectionTitle, { marginBottom: 0 }]}>账号操作</Text>
                  </View>

                  <TouchableOpacity
                    style={styles.entry}
                    activeOpacity={0.7}
                    onPress={handleLogout}
                    disabled={busy}
                  >
                    <LogOut size={18} color={colors.textSecondary} />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Text style={styles.entryText}>退出登录</Text>
                      <Text style={styles.entryDesc}>本机停止同步，云端数据保留</Text>
                    </View>
                    <ChevronRight size={18} color={colors.mutedForeground} />
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.entry, { borderTopWidth: 1, borderTopColor: colors.border }]}
                    activeOpacity={0.7}
                    onPress={() => setDeleteOpen(true)}
                    disabled={busy}
                  >
                    <ShieldAlert size={18} color={colors.error} />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Text style={[styles.entryText, { color: colors.error }]}>注销账号</Text>
                      <Text style={styles.entryDesc}>删除云端账号与全部同步数据，无法恢复</Text>
                    </View>
                    <ChevronRight size={18} color={colors.mutedForeground} />
                  </TouchableOpacity>

                  {!!error && <Text style={styles.errorText}>{error}</Text>}
                </View>

                <TouchableOpacity
                  style={styles.card}
                  activeOpacity={0.7}
                  onPress={() => navigation.navigate('PrivacyPolicy')}
                >
                  <View style={[styles.entry, { paddingVertical: 4 }]}>
                    <CheckCircle2 size={18} color={colors.textSecondary} />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Text style={styles.entryText}>数据与隐私说明</Text>
                      <Text style={styles.entryDesc}>同步了哪些数据、存在哪里</Text>
                    </View>
                    <ChevronRight size={18} color={colors.mutedForeground} />
                  </View>
                </TouchableOpacity>
              </>
            )}

            {/* ===== 未登录时的权益说明 ===== */}
            {phase === 'anonymous' && (
              <View style={styles.card}>
                <View style={styles.sectionRow}>
                  <Crown size={16} color={colors.mutedForeground} />
                  <Text style={[styles.sectionTitle, { marginBottom: 0 }]}>会员权益</Text>
                </View>
                <Text style={styles.hintText}>· 观看进度、收藏、隐藏分类与设置项在多设备间自动同步</Text>
                <Text style={[styles.hintText, { marginTop: 6 }]}>
                  · 会员最多 5 台设备，免费注册赠送 7 天试用（1 台设备）
                </Text>
                <Text style={[styles.hintText, { marginTop: 6 }]}>
                  · 换机、重装后登录即可恢复，无需重新整理
                </Text>
              </View>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <Modal visible={tvOpen} transparent animationType="fade" onRequestClose={() => setTvOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>电视登录</Text>
            <Text style={styles.modalDesc}>
              在电视的「账号与会员」页面查看 8 位登录码（形如 ABCD-1234），输入后点击「允许登录」。
            </Text>
            <Input
              value={tvCode}
              onChangeText={(v) => setTvCode(normalizeTvCode(v))}
              placeholder="ABCD-1234"
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={9}
            />
            {!!error && <Text style={styles.errorText}>{error}</Text>}
            <View style={styles.modalButtons}>
              <View style={{ flex: 1 }}>
                <Button
                  variant="secondary"
                  size="md"
                  fullWidth
                  onPress={() => {
                    setTvOpen(false);
                    setTvCode('');
                    clearError();
                  }}
                >
                  取消
                </Button>
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  variant="primary"
                  size="md"
                  fullWidth
                  loading={busy}
                  disabled={!tvCode}
                  onPress={handleApproveTv}
                >
                  允许登录
                </Button>
              </View>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={deleteOpen} transparent animationType="fade" onRequestClose={() => setDeleteOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>注销账号</Text>
            <Text style={styles.modalDesc}>
              将删除云端账号与全部同步数据，且无法恢复。本地片库与观看记录不受影响。
            </Text>
            <Input
              value={deletePassword}
              onChangeText={setDeletePassword}
              placeholder="请输入当前密码"
              secureTextEntry
              autoCapitalize="none"
            />
            {!!error && <Text style={styles.errorText}>{error}</Text>}
            <View style={styles.modalButtons}>
              <View style={{ flex: 1 }}>
                <Button
                  variant="secondary"
                  size="md"
                  fullWidth
                  onPress={() => {
                    setDeleteOpen(false);
                    setDeletePassword('');
                    clearError();
                  }}
                >
                  取消
                </Button>
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  variant="destructive"
                  size="md"
                  fullWidth
                  loading={busy}
                  disabled={!deletePassword}
                  onPress={handleDelete}
                >
                  确认注销
                </Button>
              </View>
            </View>
          </View>
        </View>
      </Modal>
    </BlurredBackground>
  );
}
