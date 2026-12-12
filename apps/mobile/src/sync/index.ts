/**
 * 手机端云同步装配（P4）。
 * initApp() 完成后调用 initSyncService()：此时数据库 provider 可用。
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

export function getMobileSyncService(): SyncService | null {
  return service;
}
