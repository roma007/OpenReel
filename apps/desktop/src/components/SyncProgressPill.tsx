/**
 * 桌面端开机自动同步浮窗（左下角，样式参照采集浮窗）。
 *
 * 仅处理启动后的首次自动同步：
 * - 同步中：显示「同步中…」药丸；
 * - 成功：持续显示「同步完成 · 拉取 X / 推送 Y」（不自动关闭，便于观察）；
 * - 失败：持续显示「同步失败 · 点击重试」，点击重新执行同步；
 * - 同步被拦截（非会员/登录失效）：显示暂停提示，点击进入账号页。
 *
 * 未登录（无会话）时不显示；首次初始化等待用户选择时也不显示。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useAppStore } from '../useAppStore';
import { CheckCircle2, Loader2, PauseCircle, RefreshCw, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getSyncStore, peekSyncService } from '@openreel/core';

type PillPhase = 'hidden' | 'syncing' | 'success' | 'error';

export function SyncProgressPill() {
  const navigate = useNavigate();
  const running = getSyncStore()((s) => s.running);
  const trigger = getSyncStore()((s) => s.trigger);
  const lastResult = getSyncStore()((s) => s.lastResult);
  const lastError = getSyncStore()((s) => s.lastError);
  const blocked = getSyncStore()((s) => s.blocked);
  const baseline = getSyncStore()((s) => s.baseline);
  const enabled = getSyncStore()((s) => s.enabled);

  const collectingActive = useAppStore((s) => {
    const progress = s.collectSourceProgress;
    return !!progress && progress.length > 0 && s.collectTrigger !== 'full';
  });

  const [phase, setPhase] = useState<PillPhase>('hidden');
  const phaseRef = useRef<PillPhase>('hidden');
  const prevRunningRef = useRef(false);
  const retryingRef = useRef(false);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;

    if (running && !wasRunning) {
      if (trigger === 'startup' || retryingRef.current) {
        retryingRef.current = false;
        setPhase('syncing');
      }
      return;
    }

    if (!running && wasRunning && phaseRef.current === 'syncing') {
      if (blocked || baseline === 'needed') {
        setPhase('hidden');
        return;
      }
      if (lastError) {
        setPhase('error');
        return;
      }
      setPhase('success');
    }
  }, [running, trigger, blocked, baseline, lastError]);

  const handleRetry = useCallback(() => {
    const service = peekSyncService();
    if (!service || !enabled || blocked || baseline === 'needed') return;
    retryingRef.current = true;
    setPhase('syncing');
    void service
      .syncNow()
      .then((res) => {
        if (!res) {
          retryingRef.current = false;
          setPhase('hidden');
        }
      })
      .catch(() => {
        retryingRef.current = false;
        setPhase('hidden');
      });
  }, [enabled, blocked, baseline]);

  const blockedText =
    blocked === 'membership'
      ? '同步已暂停 · 会员已到期'
      : blocked === 'auth'
        ? '同步已暂停 · 请重新登录'
        : null;

  if (phase === 'hidden') {
    if (!blockedText || baseline === 'needed') return null;
    return (
      <div
        className={cn('fixed left-4 z-50', collectingActive ? 'bottom-16' : 'bottom-4')}
        data-testid="sync-progress-pill"
      >
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full shadow-lg"
          onClick={() => navigate('/settings/account')}
          title={lastError || blockedText}
        >
          <PauseCircle className="size-3.5 text-amber-500" />
          <span>{blockedText}</span>
        </Button>
      </div>
    );
  }

  const pulled = lastResult?.pulled ?? 0;
  const pushed = lastResult?.pushed ?? 0;
  const successText =
    pulled > 0 || pushed > 0
      ? `同步完成 · 拉取 ${pulled} / 推送 ${pushed}`
      : '同步完成 · 已是最新';

  return (
    <div
      className={cn('fixed left-4 z-50', collectingActive ? 'bottom-16' : 'bottom-4')}
      data-testid="sync-progress-pill"
    >
      <Button
        variant="secondary"
        size="sm"
        className="rounded-full shadow-lg"
        onClick={phase === 'error' ? handleRetry : undefined}
        title={phase === 'error' && lastError ? lastError : undefined}
      >
        {phase === 'syncing' && (
          <>
            <Loader2 className="size-3.5 animate-spin" />
            <span>同步中…</span>
          </>
        )}
        {phase === 'success' && (
          <>
            <CheckCircle2 className="size-3.5 text-success" />
            <span>{successText}</span>
          </>
        )}
        {phase === 'error' && (
          <>
            <XCircle className="size-3.5 text-destructive" />
            <span>同步失败 · 点击重试</span>
            <RefreshCw className="size-3.5" />
          </>
        )}
      </Button>
    </div>
  );
}
