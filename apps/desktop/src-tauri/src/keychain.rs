// 系统安全存储（macOS Keychain / Windows 凭据管理器 / Linux Secret Service）。
//
// 只给账号模块用：保存 access/refresh 令牌与设备标识（键名以 openreel.account.* 开头）。
// 令牌绝不落 localStorage / SQLite / 日志，避免升级包被解包或误贴日志时泄露。

use keyring::Entry;

/// 服务名固定，便于「彻底清除」时按服务名遍历（如卸载工具、客服排查）。
const SERVICE: &str = "openreel.account";

fn entry(key: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, key).map_err(|e| format!("安全存储初始化失败: {e}"))
}

/// 写入/覆盖一条机密（令牌轮换时反复调用）。
#[tauri::command]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?
        .set_password(&value)
        .map_err(|e| format!("保存失败: {e}"))
}

/// 读取一条机密；不存在返回 None（未登录属正常情况，不当错误）。
#[tauri::command]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取失败: {e}")),
    }
}

/// 删除一条机密；不存在视为成功（登出可重复执行）。
#[tauri::command]
pub fn secret_delete(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除失败: {e}")),
    }
}
