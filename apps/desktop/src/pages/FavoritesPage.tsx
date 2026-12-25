import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAppStore } from '../useAppStore';
import { getProvider } from '../init';
import { MediaGrid } from '@/components/MediaCard';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ArrowLeft } from 'lucide-react';
import { getSyncStore, peekSyncService, type CloudStubItem, type Media } from '@openreel/core';
import { useBackgroundStore } from '../themes/backgroundStore';
import { PosterImage } from '@/components/PosterImage';

export default function FavoritesPage() {
  const clearBgImage = useBackgroundStore((s) => s.clearBgImage);
  useEffect(() => { clearBgImage(); }, [clearBgImage]);
  const { favorites, loadFavorites } = useAppStore();
  const navigate = useNavigate();
  const [medias, setMedias] = useState<Media[]>([]);
  const [loading, setLoading] = useState(true);
  const [cloudStubs, setCloudStubs] = useState<CloudStubItem[]>([]);
  const lastSyncAt = getSyncStore()((s) => s.lastSyncAt);

  useEffect(() => {
    (async () => {
      setLoading(true);
      await loadFavorites();
      setLoading(false);
    })();
  }, [lastSyncAt]);

  useEffect(() => {
    (async () => {
      const provider = getProvider();
      const results = await Promise.all(
        favorites.map((f) => provider.getMediaById(f.mediaId))
      );
      setMedias(results.filter((m): m is Media => m !== null));
    })();
  }, [favorites]);

  // 云端收藏但本机未采集的影片：展示片名与海报，点击去采集
  useEffect(() => {
    let alive = true;
    peekSyncService()
      ?.listStubs()
      .then((items) => {
        if (!alive) return;
        setCloudStubs(items.filter((i) => i.kind === 'favorite'));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [lastSyncAt]);

  return (
    <div className="p-6 space-y-5 max-w-7xl mx-auto">
      <div className="sticky top-0 z-10 -mx-6 px-6 pb-4">
        <div className="flex items-center gap-4">
          <Button variant="ghost" onClick={() => navigate(-1)} className="hover:text-text">
            <ArrowLeft className="size-4 mr-2" /> 返回
          </Button>
          <h1 className="text-2xl font-bold">收藏</h1>
        </div>
      </div>
      {loading ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="aspect-[2/3] rounded-lg animate-pulse-skeleton" />
          ))}
        </div>
      ) : medias.length === 0 && cloudStubs.length === 0 ? (
        <div className="flex items-center justify-center h-64 text-muted-foreground">
          暂无收藏
        </div>
      ) : (
        <>
          {medias.length > 0 && <MediaGrid items={medias} />}
          {cloudStubs.length > 0 && (
            <div className="space-y-3 pt-2">
              <div className="text-sm text-muted-foreground">
                云端收藏 · 本机未采集（采集后自动恢复收藏）
              </div>
              {cloudStubs.map((stub) => (
                <Card key={stub.mediaKey} className="p-3 flex items-center gap-4 border-dashed">
                  <div className="w-12 h-16 shrink-0 rounded-lg bg-secondary overflow-hidden">
                    <PosterImage src={stub.posterUrl || undefined} alt={stub.title || ''} className="size-full object-cover" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium truncate">{stub.title || '云端影片'}</div>
                    <div className="text-xs text-muted-foreground mt-1">
                      {stub.year ? `${stub.year} · ` : ''}来自其它设备的收藏
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => navigate(`/search?keyword=${encodeURIComponent(stub.title || '')}`)}
                  >
                    去采集
                  </Button>
                </Card>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
