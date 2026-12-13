/**
 * 云同步状态卡片（桌面端，P4）。
 *
 * 只展示 syncStore 的可展示状态，不直接碰网络与 SQL：
 * - 已开启：上次同步时间 + 待推送条数 + 立即同步
 * - 会员到期 / 需重新登录：明确说明「本地数据不动」
 * - 首次待选择：提示去完成初始化选择
 */

import { Cloud, RefreshCw } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { getSyncStore, peekSyncService } from '@openreel/core';

function formatTime(iso: number | null): string {
  if (!iso) return '尚未同步';
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return sameDay ? `今天 ${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function SyncStatusCard() {
  const enabled = getSyncStore()((s) => s.enabled);
  const pending = getSyncStore()((s) => s.pending);
  const lastSyncAt = getSyncStore()((s) => s.lastSyncAt);
  const lastError = getSyncStore()((s) => s.lastError);
  const blocked = getSyncStore()((s) => s.blocked);
  const running = getSyncStore()((s) => s.running);
  const baseline = getSyncStore()((s) => s.baseline);

  const service = peekSyncService();
  const handleSync = () => {
    if (!service) return;
    void service.syncNow();
  };

  let statusText = '未开启';
  let statusClass = 'text-muted-foreground';
  if (blocked === 'membership') {
    statusText = '会员已到期，同步已暂停（本地数据不受影响）';
    statusClass = 'text-destructive';
  } else if (blocked === 'auth') {
    statusText = '设备已被移出或登录已过期，请重新登录';
    statusClass = 'text-destructive';
  } else if (baseline === 'needed') {
    statusText = '等待选择：用本机初始化云端，或从云端覆盖本机';
    statusClass = 'text-amber-500';
  } else if (enabled) {
    statusText = '已开启';
    statusClass = 'text-emerald-500';
  }

  return (
    <Card className="p-6 mb-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Cloud className="size-4 text-muted-foreground" />
          <h2 className="text-lg font-semibold">云同步</h2>
        </div>
        <Button variant="outline" size="sm" disabled={!enabled || running || !service} onClick={handleSync}>
          <RefreshCw className={`size-4 mr-2 ${running ? 'animate-spin' : ''}`} />
          {running ? '同步中…' : lastError ? '重试同步' : '立即同步'}
        </Button>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 text-sm">
        <div>
          <div className="text-muted-foreground mb-1">状态</div>
          <div className={statusClass}>{statusText}</div>
        </div>
        <div>
          <div className="text-muted-foreground mb-1">上次同步</div>
          <div>{enabled ? formatTime(lastSyncAt) : '—'}</div>
        </div>
      </div>

      {enabled && (
        <p className="text-sm text-muted-foreground mt-4">
          {pending > 0 ? `有 ${pending} 项改动等待上传，切到后台或点「立即同步」即可推送。` : '收藏、观看进度与设置已与云端保持一致。'}
        </p>
      )}

      {lastError && enabled && (
        <p className="text-sm text-destructive mt-2">
          {lastError}
          <span className="text-muted-foreground">（自动同步会继续重试，也可以点右上角「重试同步」立刻手动同步）</span>
        </p>
      )}

      <p className="text-xs text-muted-foreground mt-4 leading-5">
        云同步只上传收藏、观看进度、线路进度、不喜欢与隐藏分类，片库本体（片源与媒体条目）始终只在本机。
        退出登录会停止同步，注销账号会删除云端副本。
      </p>
    </Card>
  );
}

/** 供账号页退出登录前调用：先把本地改动推上去（失败不阻塞退出）。 */
export async function flushSyncBeforeLogout(): Promise<void> {
  const service = peekSyncService();
  if (service) await service.flushBeforeLogout();
}
