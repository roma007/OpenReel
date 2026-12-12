import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  BadgeCheck,
  ChevronRight,
  Crown,
  Info,
  LogOut,
  Monitor,
  ShieldAlert,
  Ticket,
  Tv,
  UserRound,
  Users,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useConfirm } from '@/components/ConfirmProvider';
import { getAccountStore } from '@openreel/core';
import { SyncStatusCard, flushSyncBeforeLogout } from '@/components/SyncStatusCard';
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

/** 电视登录码规范化为 `ABCD-1234`（用户手输常漏横线或输小写）。 */
function normalizeTvCode(raw: string): string {
  const compact = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (compact.length <= 4) return compact;
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}`;
}

/** 倒计时文案（验证码 60 秒冷却） */
function cooldownText(seconds: number): string {
  return seconds > 0 ? `${seconds} 秒后可重发` : '获取验证码';
}

export default function AccountPage() {
  const navigate = useNavigate();
  const confirm = useConfirm();

  const phase = useAccount((s) => s.phase);
  const user = useAccount((s) => s.user);
  const membership = useAccount((s) => s.membership);
  const devices = useAccount((s) => s.devices);
  const deviceLimits = useAccount((s) => s.deviceLimits);
  const busy = useAccount((s) => s.busy);
  const error = useAccount((s) => s.error);

  const bootstrap = useAccount((s) => s.bootstrap);
  const login = useAccount((s) => s.login);
  const register = useAccount((s) => s.register);
  const sendCode = useAccount((s) => s.sendCode);
  const resetPassword = useAccount((s) => s.resetPassword);
  const logout = useAccount((s) => s.logout);
  const redeem = useAccount((s) => s.redeem);
  const approveDeviceCode = useAccount((s) => s.approveDeviceCode);
  const revokeDevice = useAccount((s) => s.revokeDevice);
  const deleteAccount = useAccount((s) => s.deleteAccount);
  const clearError = useAccount((s) => s.clearError);

  const [tab, setTab] = useState<FormTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [hint, setHint] = useState<string | null>(null);

  const [redeemCode, setRedeemCode] = useState('');
  const [redeemResult, setRedeemResult] = useState<string | null>(null);

  const [showDelete, setShowDelete] = useState(false);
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

  const membershipLabel = useMemo(() => {
    if (!membership) return '未登录';
    if (!membership.active) return '未开通';
    if (membership.plan === 'trial') return '试用中';
    if (membership.plan === 'manual') return '会员（人工开通）';
    return '会员';
  }, [membership]);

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
    }
  };

  const handleSubmit = async () => {
    setHint(null);
    if (tab === 'login') {
      await login(email.trim(), password);
      return;
    }
    if (tab === 'register') {
      const ok = await register(email.trim(), password, code.trim());
      if (ok) setHint('注册成功，已赠送 7 天试用');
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
      setRedeemResult(`兑换成功，会员有效期至 ${formatTime(expiresAt)}`);
      setRedeemCode('');
    }
  };

  const handleRevoke = async (deviceId: string, name: string) => {
    const ok = await confirm({
      title: '下线这台设备？',
      description: `「${name}」将立即退出登录，需要重新登录才能继续同步。`,
      confirmText: '下线',
      cancelText: '取消',
    });
    if (ok) await revokeDevice(deviceId);
  };

  const handleApproveTv = async () => {
    const code = normalizeTvCode(tvCode);
    if (!/^[A-Z]{4}-\d{4}$/.test(code)) {
      setHint('请输入电视上显示的 8 位登录码');
      return;
    }
    const ok = await approveDeviceCode(code);
    if (ok) {
      setTvOpen(false);
      setTvCode('');
      setHint(null);
    }
  };

  const handleLogout = async () => {
    const ok = await confirm({
      title: '退出登录？',
      description: '本机将停止同步；已同步的数据仍保留在云端，重新登录即可恢复。',
      confirmText: '退出',
      cancelText: '取消',
    });
    if (ok) {
      // 先把未推送的本地改动送上去，再退出（网络失败不阻塞退出）
      await flushSyncBeforeLogout();
      await logout();
    }
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: '注销账号？',
      description: '将删除云端账号与全部同步数据，且无法恢复。本地片库与观看记录不受影响。',
      confirmText: '确认注销',
      cancelText: '取消',
      variant: 'destructive',
    });
    if (!ok) return;
    const done = await deleteAccount(deletePassword);
    if (done) {
      setShowDelete(false);
      setDeletePassword('');
      setHint(null);
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="sticky top-0 z-10 -mx-6 px-6 pb-4">
        <div className="flex items-center gap-4">
          <Button variant="ghost" onClick={() => navigate('/settings')} className="hover:text-text">
            <ArrowLeft className="size-4 mr-2" />
            返回
          </Button>
          <h1 className="text-2xl font-bold">账号与会员</h1>
        </div>
      </div>

      {phase === 'unknown' && (
        <Card className="p-6 mb-6">
          <div className="flex items-center gap-3 text-muted-foreground">
            <UserRound className="size-4" />
            <span>正在检查登录状态…</span>
          </div>
          {error && (
            <div className="mt-4 flex items-center gap-3">
              <p className="text-sm text-destructive">{error}</p>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void bootstrap(true)}>
                重试
              </Button>
            </div>
          )}
        </Card>
      )}

      {/* ============ 未登录：登录 / 注册 / 找回密码 ============ */}
      {phase === 'anonymous' && (
        <Card className="p-6 mb-6">
          <div className="flex items-center gap-2 mb-6">
            {(Object.keys(TAB_LABEL) as FormTab[]).map((key) => (
              <button
                key={key}
                onClick={() => switchTab(key)}
                className={`px-4 py-2 rounded-lg text-sm transition-colors ${
                  tab === key
                    ? 'bg-[var(--color-hover-alpha)] text-text'
                    : 'text-muted-foreground hover:bg-secondary/40'
                }`}
              >
                {TAB_LABEL[key]}
              </button>
            ))}
          </div>

          <div className="space-y-4 max-w-md">
            <div>
              <label className="text-sm text-muted-foreground mb-1.5 block">邮箱</label>
              <Input
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            {tab !== 'login' && (
              <div>
                <label className="text-sm text-muted-foreground mb-1.5 block">邮箱验证码</label>
                <div className="flex items-center gap-2">
                  <Input
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="6 位数字"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                  <Button
                    variant="outline"
                    className="shrink-0"
                    disabled={busy || cooldown > 0}
                    onClick={handleSendCode}
                  >
                    {cooldownText(cooldown)}
                  </Button>
                </div>
              </div>
            )}

            <div>
              <label className="text-sm text-muted-foreground mb-1.5 block">
                {tab === 'reset' ? '新密码' : '密码'}
              </label>
              <Input
                type="password"
                autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
                placeholder="至少 8 位"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            <Button className="w-full" disabled={busy} onClick={handleSubmit}>
              {busy ? '处理中…' : TAB_LABEL[tab]}
            </Button>

            {hint && (
              <p className="text-sm text-muted-foreground flex items-center gap-2">
                <Info className="size-4 shrink-0" />
                {hint}
              </p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}

            <p className="text-xs text-muted-foreground leading-relaxed pt-2 border-t border-border">
              登录后即可把收藏、观看进度与设置同步到其他设备。未登录时 App 行为与以前完全一致，
              不会上传任何数据。
            </p>
          </div>
        </Card>
      )}

      {/* ============ 已登录 ============ */}
      {phase === 'signedIn' && (
        <>
          <Card className="p-6 mb-6">
            <div className="flex items-start justify-between gap-6">
              <div className="flex items-center gap-3 min-w-0">
                <UserRound className="size-5 text-muted-foreground shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium truncate">{user?.email}</div>
                  <div className="text-sm text-muted-foreground mt-1">
                    注册于 {formatTime(user?.createdAt)}
                  </div>
                </div>
              </div>
              <Badge variant={memberActive ? 'default' : 'outline'} className="shrink-0">
                {membershipLabel}
              </Badge>
            </div>

            <div className="mt-5 pt-5 border-t border-border grid grid-cols-2 gap-4 text-sm">
              <div>
                <div className="text-muted-foreground mb-1">会员状态</div>
                <div>{memberActive ? `有效期至 ${formatTime(membership?.expiresAt)}` : '未开通云同步'}</div>
              </div>
              <div>
                <div className="text-muted-foreground mb-1">已用设备</div>
                <div>
                  {devices.filter((d) => !d.revoked).length} / {limit} 台
                  <span className="text-muted-foreground">
                    （{memberActive ? '会员额度' : '免费额度'}）
                  </span>
                </div>
              </div>
            </div>

            {!memberActive && (
              <p className="text-sm text-muted-foreground mt-4 flex items-start gap-2">
                <Info className="size-4 shrink-0 mt-0.5" />
                {membership?.trialUsed
                  ? '试用已结束，兑换激活码后可继续在多台设备间同步。'
                  : '当前账号未开通云同步，兑换激活码即可开启。'}
              </p>
            )}
          </Card>

          <SyncStatusCard />

          {/* 兑换激活码 */}
          <Card className="p-6 mb-6">
            <div className="flex items-center gap-3 mb-4">
              <Ticket className="size-4 text-muted-foreground" />
              <h2 className="text-lg font-semibold">兑换激活码</h2>
            </div>
            <div className="flex items-center gap-2 max-w-xl">
              <Input
                placeholder="OR-XXXX-XXXX-XXXX"
                value={redeemCode}
                onChange={(e) => setRedeemCode(e.target.value.toUpperCase())}
              />
              <Button className="shrink-0" disabled={busy || !redeemCode.trim()} onClick={handleRedeem}>
                兑换
              </Button>
            </div>
            {redeemResult && (
              <p className="text-sm text-[var(--color-swift-active-track)] mt-3 flex items-center gap-2">
                <BadgeCheck className="size-4" />
                {redeemResult}
              </p>
            )}
          </Card>

          {/* 电视登录 */}
          <Card className="p-6 mb-6">
            <div className="flex items-center gap-3 mb-4">
              <Tv className="size-4 text-muted-foreground" />
              <h2 className="text-lg font-semibold">电视登录码</h2>
            </div>
            <p className="text-sm text-muted-foreground mb-4">
              电视的「账号与会员」页会显示 8 位登录码（形如 ABCD-1234），输入后即可授权该电视登录本账号。
            </p>
            <div className="flex items-center gap-2 max-w-xl">
              <Input
                placeholder="ABCD-1234"
                value={tvCode}
                onChange={(e) => setTvCode(normalizeTvCode(e.target.value))}
              />
              <Button
                className="shrink-0"
                disabled={busy || !tvCode}
                onClick={handleApproveTv}
              >
                允许登录
              </Button>
            </div>
            {error && <p className="text-sm text-destructive mt-3">{error}</p>}
          </Card>

          {/* 设备管理 */}
          <Card className="p-6 mb-6">
            <div className="flex items-center gap-3 mb-4">
              <Monitor className="size-4 text-muted-foreground" />
              <h2 className="text-lg font-semibold">设备管理</h2>
              <span className="text-sm text-muted-foreground">
                会员最多 {deviceLimits.member} 台，免费 {deviceLimits.free} 台
              </span>
            </div>

            <div className="divide-y divide-border">
              {devices.length === 0 && (
                <div className="py-4 text-sm text-muted-foreground">暂无设备记录</div>
              )}
              {devices.map((device) => {
                const name = device.name || PLATFORM_LABEL[device.platform || 'unknown'] || '未知设备';
                return (
                  <div key={device.id} className="flex items-center justify-between py-3 gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate">{name}</span>
                        {device.current && <Badge variant="secondary">本机</Badge>}
                        {device.revoked && <Badge variant="outline">已下线</Badge>}
                      </div>
                      <div className="text-sm text-muted-foreground mt-1">
                        最近活跃 {formatTime(device.lastSeenAt)}
                      </div>
                    </div>
                    {!device.current && !device.revoked && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={busy}
                        onClick={() => handleRevoke(device.id, name)}
                      >
                        下线
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </Card>

          {/* 账号操作 */}
          <Card className="p-6 mb-6">
            <div className="flex items-center gap-3 mb-4">
              <ShieldAlert className="size-4 text-muted-foreground" />
              <h2 className="text-lg font-semibold">账号操作</h2>
            </div>

            <div className="flex items-center justify-between py-3 border-b border-border">
              <div>
                <div>退出登录</div>
                <div className="text-sm text-muted-foreground mt-1">本机停止同步，云端数据保留</div>
              </div>
              <Button variant="outline" disabled={busy} onClick={handleLogout}>
                <LogOut className="size-4 mr-2" />
                退出
              </Button>
            </div>

            <div className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <div>注销账号</div>
                  <div className="text-sm text-muted-foreground mt-1">
                    删除云端账号与全部同步数据，无法恢复
                  </div>
                </div>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setShowDelete((v) => !v)}
                >
                  注销
                </Button>
              </div>

              {showDelete && (
                <div className="mt-4 p-4 rounded-lg bg-[var(--color-secondary-alpha)]">
                  <p className="text-sm text-muted-foreground mb-3">
                    请输入当前账号的密码以确认注销：
                  </p>
                  <div className="flex items-center gap-2 max-w-md">
                    <Input
                      type="password"
                      placeholder="当前密码"
                      value={deletePassword}
                      onChange={(e) => setDeletePassword(e.target.value)}
                    />
                    <Button
                      variant="destructive"
                      className="shrink-0"
                      disabled={busy || !deletePassword}
                      onClick={handleDelete}
                    >
                      确认注销
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {error && <p className="text-sm text-destructive mt-4">{error}</p>}
          </Card>

          <Card className="p-4">
            <button
              className="flex items-center justify-between py-3 w-[calc(100%+2rem)] text-left hover:bg-secondary/50 transition-colors -mx-4 px-4"
              onClick={() => navigate('/about/privacy')}
            >
              <div className="flex items-center gap-3">
                <Users className="size-4 text-muted-foreground" />
                <span>数据与隐私说明</span>
              </div>
              <ChevronRight className="size-4 text-muted-foreground" />
            </button>
          </Card>
        </>
      )}

      {/* 未登录时的引导（非错误态）：让用户知道入口用途 */}
      {phase === 'anonymous' && (
        <Card className="p-6">
          <div className="flex items-center gap-3 mb-4">
            <Crown className="size-4 text-muted-foreground" />
            <h2 className="text-lg font-semibold">会员权益</h2>
          </div>
          <ul className="text-sm text-muted-foreground space-y-2 leading-relaxed">
            <li>· 观看进度、收藏、隐藏分类与设置项在多设备间自动同步</li>
            <li>· 会员最多 5 台设备，免费注册赠送 7 天试用（1 台设备）</li>
            <li>· 换机、重装后登录即可恢复，无需重新整理</li>
          </ul>
        </Card>
      )}
    </div>
  );
}
