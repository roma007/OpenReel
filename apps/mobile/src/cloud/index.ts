/**
 * 手机端账号客户端装配。
 *
 * 令牌写入 expo-secure-store（iOS Keychain / Android Keystore），绝不进 AsyncStorage。
 * 接口与榜单/更新同域：https://openreel.openapp.asia/api
 */

import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import {
  AccountClient,
  DeviceIdentity,
  SessionStore,
  setAccountClient,
  type DevicePlatform,
  type SecureStoreAdapter,
} from '@openreel/core';

export const CLOUD_BASE_URL = 'https://openreel.openapp.asia/api';

/** SecureStore 的键只允许字母数字与 ._-，这里键名（openreel.account.*）符合要求。 */
const secureStore: SecureStoreAdapter = {
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) => SecureStore.setItemAsync(key, value),
  delete: (key) => SecureStore.deleteItemAsync(key),
};

const platform: DevicePlatform = Platform.OS === 'ios' ? 'ios' : 'android';

const deviceIdentity = new DeviceIdentity(
  secureStore,
  platform,
  Constants.deviceName || (Platform.OS === 'ios' ? 'iPhone' : '安卓手机')
);

export const accountClient = new AccountClient({
  baseUrl: CLOUD_BASE_URL,
  sessionStore: new SessionStore(secureStore),
  deviceIdentity,
});

setAccountClient(accountClient);
