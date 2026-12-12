/**
 * 首次登录初始化选择（桌面端，P4）。
 *
 * 只有「本机有行为数据 + 云端也已有数据」时才出现：
 * - 用本机数据初始化云端：把本机收藏/进度等一次性上传（推荐，保留当前设备状态）
 * - 从云端拉取覆盖本机：用云端数据覆盖本机（换机场景）
 *
 * 云端为空或本机为空时 service 会自动处理，不弹此框。
 */

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { getSyncService, getSyncStore } from '@openreel/core';

export function SyncBaselineModal() {
  const baseline = getSyncStore()((s) => s.baseline);
  const cloudRecords = getSyncStore()((s) => s.cloudRecords);
  const [busy, setBusy] = useState<'local' | 'cloud' | null>(null);
  const [confirmCloud, setConfirmCloud] = useState(false);

  if (baseline !== 'needed') return null;

  const choose = async (choice: 'local' | 'cloud') => {
    setBusy(choice);
    try {
      await getSyncService().chooseBaseline(choice);
    } finally {
      setBusy(null);
      setConfirmCloud(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/70">
      <Card className="max-w-lg w-full p-6 space-y-4">
        <h2 className="text-lg font-semibold text-center">云端已有你的数据</h2>
        <p className="text-sm text-muted-foreground">
          云端已有 {cloudRecords} 项收藏 / 观看记录，本机也有数据。请选择这次以哪边为准，之后会自动保持同步。
        </p>
        {!confirmCloud ? (
          <div className="space-y-3">
            <button
              className="w-full text-left rounded-lg border border-border p-3 hover:bg-accent transition-colors disabled:opacity-60"
              disabled={busy !== null}
              onClick={() => void choose('local')}
            >
              <div className="text-sm font-medium">用本机数据初始化云端（推荐）</div>
              <div className="text-xs text-muted-foreground mt-1">
                把本机的收藏、观看进度、隐藏分类与设置上传到云端，保留当前这台设备的状态。
              </div>
            </button>
            <button
              className="w-full text-left rounded-lg border border-border p-3 hover:bg-accent transition-colors disabled:opacity-60"
              disabled={busy !== null}
              onClick={() => setConfirmCloud(true)}
            >
              <div className="text-sm font-medium">从云端拉取覆盖本机</div>
              <div className="text-xs text-muted-foreground mt-1">
                适合刚换设备：用云端记录替换本机收藏与观看进度。
              </div>
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-destructive">
              这会把本机的收藏、观看进度、不喜欢与隐藏分类替换为云端版本，本机原有数据会被覆盖且无法撤销。片库与片源配置不受影响。
            </p>
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" disabled={busy !== null} onClick={() => setConfirmCloud(false)}>
                返回
              </Button>
              <Button variant="destructive" className="flex-1" disabled={busy !== null} onClick={() => void choose('cloud')}>
                {busy === 'cloud' ? '正在拉取…' : '确认覆盖本机'}
              </Button>
            </div>
          </div>
        )}
        {busy === 'local' && <p className="text-xs text-muted-foreground text-center">正在上传本机数据…</p>}
      </Card>
    </div>
  );
}
