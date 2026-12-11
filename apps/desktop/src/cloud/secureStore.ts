/**
 * 桌面端安全存储适配器：调用 Rust 侧 keychain 命令（macOS Keychain / Windows 凭据管理器）。
 *
 * 只允许存两类键：openreel.account.session（令牌）与 openreel.account.device（设备标识）。
 * 浏览器里跑 vite dev（没有 Tauri 环境）时降级为内存存储：宁可刷新后要重新登录，
 * 也不能把令牌写进 localStorage。
 */

import { invoke } from '@tauri-apps/api/core';
import { MemorySecureStore, type SecureStoreAdapter } from '@openreel/core';

const memory = new MemorySecureStore();

function hasTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const desktopSecureStore: SecureStoreAdapter = {
  async get(key) {
    if (!hasTauri()) return memory.get(key);
    return (await invoke<string | null>('secret_get', { key })) ?? null;
  },
  async set(key, value) {
    if (!hasTauri()) return memory.set(key, value);
    await invoke('secret_set', { key, value });
  },
  async delete(key) {
    if (!hasTauri()) return memory.delete(key);
    await invoke('secret_delete', { key });
  },
};
