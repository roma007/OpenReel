import { getHttpClient } from '../utils/httpClient';

/**
 * 在线升级检查服务（移动端 Android / TV / TV Launcher 共用）。
 *
 * 数据源只有自有服务器：`https://openreel.openapp.asia/updates/mobile.json`
 * （GitHub Actions 发版时直传）。项目不再依赖 GitHub，也不回退 GitHub API。
 *
 * - 当前版本号由调用端提供（RN 侧 Constants.expoConfig.version）。
 * - APK 资产匹配前缀区分端：
 *   - 移动端：`app-release-v`（build.gradle 铁律命名）
 *   - TV 端：`openreel-tv-release-v`（CI 重命名，避免与移动端同名冲突）
 *   - TV Launcher：`openreel-tv-launcher-release-v`
 */

export const SERVER_MANIFEST_URL = 'https://openreel.openapp.asia/updates/mobile.json';

export interface LatestRelease {
  /** 形如 1.0.192（已去掉 v 前缀） */
  version: string;
  /** release 说明 */
  notes: string;
  /** 全部资产 */
  assets: ReleaseAsset[];
}

export interface ReleaseAsset {
  name: string;
  downloadUrl: string;
  size: number;
}

interface ServerManifest {
  version?: string;
  notes?: string;
  assets?: Array<{ name?: string; downloadUrl?: string; size?: number }>;
}

/**
 * 拉取最新版本信息。
 *
 * 服务器在未正式发版时返回占位清单（version `0.0.0`、assets 为空），
 * 调用端用 compareVersions 判断后即为「已是最新」，不会误报更新。
 * 网络失败直接抛错，由 UI 展示「检查失败」；不再回退 GitHub。
 */
export async function fetchLatestRelease(): Promise<LatestRelease> {
  const res = await getHttpClient().get(SERVER_MANIFEST_URL, {
    mode: 'cors',
    timeout: 15000,
  });
  const data = res.data as ServerManifest;
  if (!data || typeof data.version !== 'string' || !data.version) {
    throw new Error('未获取到版本信息');
  }
  return {
    version: data.version.replace(/^v/i, ''),
    notes: typeof data.notes === 'string' ? data.notes : '',
    assets: (Array.isArray(data.assets) ? data.assets : [])
      .filter((a) => a && typeof a.name === 'string' && typeof a.downloadUrl === 'string')
      .map((a) => ({
        name: a.name as string,
        downloadUrl: a.downloadUrl as string,
        size: typeof a.size === 'number' ? a.size : 0,
      })),
  };
}

/**
 * 比较两个语义化版本号。
 * 返回 1 表示 a 更新，-1 表示 b 更新，0 表示相等。
 * 非数字段按 0 处理（如 1.0.192-beta 视为 1.0.192）。
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((s) => parseInt(s, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((s) => parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 按文件名前缀挑选 APK 资产（移动端传 'app-release-v'，TV 传 'openreel-tv-release-v'） */
export function pickApkAsset(release: LatestRelease, prefix: string): ReleaseAsset | null {
  return release.assets.find((a) => a.name.startsWith(prefix) && a.name.endsWith('.apk')) ?? null;
}
