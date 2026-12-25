import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAppStore } from '../useAppStore';
import { useConfirm } from '@/components/ConfirmProvider';
import { getProvider } from '../init';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Trash2, Play, ArrowLeft } from 'lucide-react';
import { getSyncStore, peekSyncService, type CloudStubItem, type Media } from '@openreel/core';
import { useBackgroundStore } from '../themes/backgroundStore';
import { PosterImage } from '@/components/PosterImage';

export default function HistoryPage() {
  const clearBgImage = useBackgroundStore((s) => s.clearBgImage);
  useEffect(() => { clearBgImage(); }, [clearBgImage]);
  const { watchHistory, loadWatchHistory, clearHistory, removeHistoryItem } = useAppStore();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [mediaMap, setMediaMap] = useState<Record<string, Media | null>>({});
  const [cloudStubs, setCloudStubs] = useState<CloudStubItem[]>([]);
  const lastSyncAt = getSyncStore()((s) => s.lastSyncAt);

  useEffect(() => {
    loadWatchHistory(1);
  }, [lastSyncAt]);

  useEffect(() => {
    (async () => {
      const provider = getProvider();
      const ids = [...new Set(watchHistory.map((h) => h.mediaId))];
      const entries = await Promise.all(
        ids.map(async (id) => [id, await provider.getMediaById(id)] as const)
      );
      setMediaMap(Object.fromEntries(entries));
    })();
  }, [watchHistory]);

  // 云同步：本机未采集的云端进度（换机后「继续观看」仍能看到片名与进度）
  useEffect(() => {
    let alive = true;
    peekSyncService()
      ?.listStubs()
      .then((items) => {
        if (!alive) return;
        setCloudStubs(items.filter((i) => i.kind !== 'favorite'));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [lastSyncAt]);

  const handleClear = async () => {
    const ok = await confirm({
      title: '清除观看历史',
      description: '确定清除所有观看历史吗？此操作不可撤销。',
      confirmText: '清除',
      variant: 'destructive',
    });
    if (ok) {
      clearHistory();
    }
  };

  return (
    <div className="p-6 space-y-5 max-w-7xl mx-auto">
      <div className="sticky top-0 z-10 -mx-6 px-6 pb-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Button variant="ghost" onClick={() => navigate(-1)} className="hover:text-text">
              <ArrowLeft className="size-4 mr-2" /> 返回
            </Button>
            <h1 className="text-2xl font-bold">观看历史</h1>
          </div>
          {watchHistory.length > 0 && (
            <Button variant="outline" onClick={handleClear} className="text-error hover:text-error shrink-0">
              <Trash2 className="size-4" /> 清除全部
            </Button>
          )}
        </div>
      </div>

      {watchHistory.length === 0 && cloudStubs.length === 0 ? (
        <div className="flex items-center justify-center h-64 text-muted-foreground">
          暂无观看历史
        </div>
      ) : (
        <div className="space-y-3">
          {watchHistory.map((h) => {
            const m = mediaMap[h.mediaId];
            const pct = h.duration > 0 ? Math.round((h.progress / h.duration) * 100) : 0;
            return (
              <Card key={h.id} className="p-3 flex items-center gap-4 hover:border-highlight transition-colors">
                <div className="w-12 h-16 shrink-0 rounded-lg bg-secondary overflow-hidden">
                  <PosterImage src={m?.posterUrl} alt={m?.title} className="size-full object-cover" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-medium truncate">{m?.title || '未知视频'}</div>
                  <div className="text-xs text-muted-foreground mt-1">
                    观看至 {pct}% · {new Date(h.updatedAt).toLocaleString()}
                  </div>
                  <div className="h-1 bg-secondary rounded-full mt-2 overflow-hidden">
                    <div className="h-full bg-muted-foreground transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <div className="flex gap-2">
                  {h.episodeId && (
                    <Button size="sm">
                      <Play className="size-3" /> 继续
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => removeHistoryItem(h.mediaId)}
                    className="hover:text-error"
                  >
                    <Trash2 className="size-4 text-muted-foreground" />
                  </Button>
                </div>
              </Card>
            );
          })}

          {cloudStubs.length > 0 && (
            <>
              <div className="pt-3 text-sm text-muted-foreground">
                云端记录 · 本机未采集（采集该片后可继续观看）
              </div>
              {cloudStubs.map((s2) => {
                const pct = s2.duration > 0 ? Math.round((s2.progress / s2.duration) * 100) : 0;
                return (
                  <Card key={s2.mediaKey} className="p-3 flex items-center gap-4 border-dashed">
                    <div className="w-12 h-16 shrink-0 rounded-lg bg-secondary overflow-hidden">
                      <PosterImage src={s2.posterUrl || undefined} alt={s2.title || ''} className="size-full object-cover" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{s2.title || '云端影片'}</div>
                      <div className="text-xs text-muted-foreground mt-1">
                        {s2.year ? `${s2.year} · ` : ''}观看至 {pct}% · 来自其它设备
                      </div>
                      <div className="h-1 bg-secondary rounded-full mt-2 overflow-hidden">
                        <div className="h-full bg-muted-foreground/60 transition-all" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigate(`/search?keyword=${encodeURIComponent(s2.title || '')}`)}
                    >
                      去采集
                    </Button>
                  </Card>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}