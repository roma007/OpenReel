/**
 * TV 端账号客户端装配。
 *
 * 电视没有键盘可用，不提供邮箱密码登录——只走「手机扫码授权」设备码流程（见 AccountScreen）。
 * 令牌写入 expo-secure-store（Android Keystore），绝不进 AsyncStorage。
 */

import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import {
  AccountClient,
  DeviceIdentity,
  SessionStore,
  setAccountClient,
  type SecureStoreAdapter,
} from '@openreel/core';

export const CLOUD_BASE_URL = 'https://openreel.openapp.asia/api';

const secureStore: SecureStoreAdapter = {
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) => SecureStore.setItemAsync(key, value),
  delete: (key) => SecureStore.deleteItemAsync(key),
};

const deviceIdentity = new DeviceIdentity(secureStore, 'tv', Constants.deviceName || '客厅电视');

export const accountClient = new AccountClient({
  baseUrl: CLOUD_BASE_URL,
  sessionStore: new SessionStore(secureStore),
  deviceIdentity,
});

setAccountClient(accountClient);
