/**
 * 桌面端开机自动同步浮窗（左下角，样式参照采集浮窗）。
 *
 * 仅在 APP 启动后的首次自动同步时出现：
 * - 同步中：显示「同步中…」小药丸；
 * - 成功：短暂显示「同步完成 · 下载 X / 上传 Y」，约 3 秒后自动收起；
 * - 失败：显示「同步失败 · 点击重试」，点击重新执行同步。
 *
 * 未登录/非会员/首次初始化等待选择时不会进入 running，因此不会显示。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useAppStore } from '../useAppStore';
import { CheckCircle2, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getSyncStore, peekSyncService } from '@openreel/core';

type PillPhase = 'hidden' | 'syncing' | 'success' | 'error';

const SUCCESS_HIDE_MS = 3000;

export function SyncProgressPill() {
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
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    return () => clearHideTimer();
  }, [clearHideTimer]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;

    if (running && !wasRunning) {
      if (trigger === 'startup' || retryingRef.current) {
        clearHideTimer();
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
      clearHideTimer();
      hideTimerRef.current = setTimeout(() => {
        setPhase('hidden');
        hideTimerRef.current = undefined;
      }, SUCCESS_HIDE_MS);
    }
  }, [running, trigger, blocked, baseline, lastError, clearHideTimer]);

  const handleRetry = useCallback(() => {
    const service = peekSyncService();
    if (!service || !enabled || blocked || baseline === 'needed') return;
    retryingRef.current = true;
    clearHideTimer();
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
  }, [enabled, blocked, baseline, clearHideTimer]);

  if (phase === 'hidden') return null;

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
