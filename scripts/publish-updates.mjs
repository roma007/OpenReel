#!/usr/bin/env node
/**
 * 发版时把安装包和升级清单直传自有服务器。
 *
 * 由 GitHub Actions 的 publish-updates job 调用；也可在本地手动执行：
 *   OPENREEL_UPLOAD_TOKEN=xxx VERSION=1.0.258 ARTIFACTS_DIR=./artifacts \
 *     node scripts/publish-updates.mjs
 *
 * 产出：
 *   /srv/www/openreel/updates/<安装包>
 *   /srv/www/openreel/updates/mobile.json   （手机 / TV / TV Launcher）
 *   /srv/www/openreel/updates/latest.json   （桌面 Windows Tauri updater）
 *
 * 说明：
 * - 安装包先传，清单最后传，避免清单指向尚未上传的文件；
 * - 上传走 HTTPS + Bearer token（服务器 127.0.0.1:8099 的上传服务），不依赖公网 22；
 * - 单个文件失败重试 3 次，仍失败则整体退出码 1，让 CI 变红。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = path.resolve(process.env.ARTIFACTS_DIR || path.join(ROOT, 'artifacts'));
const BASE = (process.env.UPLOAD_BASE_URL || 'https://openreel.openapp.asia').replace(/\/$/, '');
const TOKEN = process.env.OPENREEL_UPLOAD_TOKEN || '';
const VERSION = String(
  process.env.VERSION ||
    JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
).replace(/^v/i, '');
const NOTES = process.env.RELEASE_NOTES || `OpenReel ${VERSION}`;
const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;

if (!TOKEN) {
  console.error('[publish] 缺少 OPENREEL_UPLOAD_TOKEN');
  process.exit(1);
}
if (!fs.existsSync(ARTIFACTS)) {
  console.error(`[publish] artifacts 目录不存在：${ARTIFACTS}`);
  process.exit(1);
}

/** 递归列出产物文件。 */
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // macOS .app 内部文件不参与分发，避免把 Info.plist 等一起传上去。
      if (entry.name.endsWith('.app')) continue;
      out.push(...walk(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** 需要上传的文件类型（白名单）。未签名的 Tauri Android 产物不分发。 */
function shouldUpload(name) {
  if (/-unsigned\.apk$/i.test(name)) return false;
  return (
    /\.(apk|dmg|exe|msi|sig|zip)$/i.test(name) ||
    /\.app\.tar\.gz$/i.test(name)
  );
}

const files = walk(ARTIFACTS).filter((f) => shouldUpload(path.basename(f)));
const byName = new Map();
for (const file of files) {
  const name = path.basename(file);
  if (!byName.has(name)) byName.set(name, file);
}

if (byName.size === 0) {
  console.error(`[publish] ${ARTIFACTS} 下没有可上传的安装包`);
  process.exit(1);
}

console.log(`[publish] 版本 ${VERSION}，待上传 ${byName.size} 个文件`);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function post(name, body) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${BASE}/upload/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/octet-stream',
        },
        body,
        duplex: 'half',
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      return;
    } catch (err) {
      lastError = err;
      console.log(`[publish] ${name} 第 ${attempt}/3 次失败：${err.message}`);
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw new Error(`${name} 上传失败：${lastError?.message}`);
}

async function uploadFile(name, file) {
  const size = fs.statSync(file).size;
  console.log(`[publish] 上传 ${name}（${(size / 1024 / 1024).toFixed(1)} MB）`);
  await post(name, fs.createReadStream(file));
}

async function uploadJson(name, value) {
  console.log(`[publish] 上传清单 ${name}`);
  await post(name, JSON.stringify(value, null, 2));
}

const startedAt = Date.now();

// 1. 安装包与签名
for (const [name, file] of byName) {
  await uploadFile(name, file);
}

// 2. 手机 / TV / TV Launcher 升级清单
const apkAssets = [...byName.entries()]
  .filter(([name]) => name.toLowerCase().endsWith('.apk'))
  .map(([name, file]) => ({
    name,
    downloadUrl: `${BASE}/updates/${encodeURIComponent(name)}`,
    size: fs.statSync(file).size,
  }));

if (apkAssets.length > 0) {
  await uploadJson('mobile.json', {
    version: VERSION,
    notes: NOTES,
    updatedAt: new Date().toISOString(),
    assets: apkAssets,
  });
} else {
  console.warn('[publish] 没有 APK，跳过 mobile.json（保留服务器上的旧清单）');
}

// 3. 桌面 Windows Tauri updater 清单
const sigName = [...byName.keys()].find((name) => /-setup\.exe\.sig$/i.test(name));
if (!sigName) {
  console.warn('[publish] 没有 *-setup.exe.sig（未配置签名密钥？），跳过 latest.json');
} else {
  const exeName = sigName.replace(/\.sig$/i, '');
  if (!byName.has(exeName)) {
    console.warn(`[publish] 找到签名 ${sigName} 但缺少安装包 ${exeName}，跳过 latest.json`);
  } else {
    const signature = fs.readFileSync(byName.get(sigName), 'utf8').trim();
    await uploadJson('latest.json', {
      version: VERSION,
      notes: NOTES,
      pub_date: new Date().toISOString(),
      platforms: {
        'windows-x86_64': {
          signature,
          url: `${BASE}/updates/${encodeURIComponent(exeName)}`,
        },
      },
    });
  }
}

console.log(
  `[publish] 完成：${byName.size} 个文件，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
);
