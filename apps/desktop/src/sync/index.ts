/**
 * 桌面端云同步装配（P4）。
 *
 * 在 initApp() 完成之后调用 initSyncService()：此时数据库 provider 可用。
 * 同步只在「已登录 + 会员有效」时运行，未登录时 start() 不会发任何请求。
 */

import { SyncService, setSyncService } from '@openreel/core';
import { getProvider } from '../init';
import { accountClient } from '../cloud';

let service: SyncService | null = null;

export function initSyncService(): SyncService {
  if (service) return service;
  service = new SyncService({
    db: getProvider(),
    account: accountClient,
    log: (m) => console.log(`[Sync] ${m}`),
  });
  setSyncService(service);
  return service;
}

export function getDesktopSyncService(): SyncService | null {
  return service;
}
