/**
 * 桌面端账号客户端装配。
 *
 * - 网络：优先用 Tauri HTTP 插件（不受 webview CORS 限制），插件不可用时退回全局 fetch；
 * - 令牌：走 Rust keychain 命令（系统安全存储）；
 * - 基址：与榜单/更新同域，接口在 /api 下。
 */

import {
  AccountClient,
  DeviceIdentity,
  SessionStore,
  defaultCloudFetch,
  setAccountClient,
  type CloudFetch,
  type CloudResponse,
} from '@openreel/core';
import { desktopSecureStore } from './secureStore';

export const CLOUD_BASE_URL = 'https://openreel.openapp.asia/api';

function parseResponse(status: number, text: string): CloudResponse {
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { ok: false, error: { code: 'BAD_RESPONSE', message: '服务返回内容异常' } };
    }
  }
  return { status, json };
}

const tauriCloudFetch: CloudFetch = async (url, init) => {
  const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
  const res = await tauriFetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    connectTimeout: init.timeoutMs ?? 20000,
  });
  return parseResponse(res.status, await res.text());
};

/** 有 Tauri 就插件直连，否则走默认 fetch（vite dev / 测试环境）。 */
const cloudFetch: CloudFetch = async (url, init) => {
  const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  if (!inTauri) return defaultCloudFetch(url, init);
  try {
    return await tauriCloudFetch(url, init);
  } catch (err) {
    // 插件抛错多为网络层失败；交给默认实现给出统一的中文错误码
    if ((err as Error)?.name === 'AbortError') return defaultCloudFetch(url, init);
    throw err;
  }
};

const deviceIdentity = new DeviceIdentity(
  desktopSecureStore,
  'desktop',
  typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent) ? 'Windows 桌面端' : 'Mac 桌面端'
);

export const accountClient = new AccountClient({
  baseUrl: CLOUD_BASE_URL,
  sessionStore: new SessionStore(desktopSecureStore),
  deviceIdentity,
  fetchImpl: cloudFetch,
});

setAccountClient(accountClient);
