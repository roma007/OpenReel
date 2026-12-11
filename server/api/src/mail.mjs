/**
 * 邮件发送：两种驱动
 * - log（默认）：把邮件内容写进 /data/mail.log + systemd journal，用于联调与应急；
 * - directmail：阿里云邮件推送 SingleSendMail（RPC 签名，纯 fetch 实现，无 SDK）。
 *
 * 说明：阿里云 DirectMail 需要先控制台创建发信地址并通过域名验证（SPF/DKIM），
 * 未配置密钥时保持 log 驱动，接口仍可跑通（验证码可在服务器日志里取）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.mjs';

const percentEncode = (s) =>
  encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%7E/g, '~');

function parseFrom(from) {
  // "OpenReel <no-reply@openapp.asia>" → { name, address }
  const m = /^(.*)<([^>]+)>\s*$/.exec(from);
  if (m) return { name: m[1].trim() || 'OpenReel', address: m[2].trim() };
  return { name: 'OpenReel', address: from };
}

async function sendViaDirectMail({ to, subject, html, text }) {
  const params = {
    Action: 'SingleSendMail',
    Format: 'JSON',
    Version: '2015-11-23',
    AccessKeyId: config.aliyunKeyId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    AccountName: config.mailFromAddress,
    AddressType: '1',
    ReplyToAddress: 'false',
    ToAddress: to,
    Subject: subject,
  };
  if (html) params.HtmlBody = html;
  if (text) params.TextBody = text;

  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&');
  const stringToSign = `POST&${percentEncode('/')}&${percentEncode(canonical)}`;
  const signature = crypto
    .createHmac('sha1', `${config.aliyunKeySecret}&`)
    .update(stringToSign)
    .digest('base64');

  const body = `${canonical}&Signature=${percentEncode(signature)}`;
  const res = await fetch(config.mailEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.Code) {
    throw new Error(`DirectMail 发送失败: ${res.status} ${json.Code || ''} ${json.Message || ''}`);
  }
  return json;
}

function appendLog(entry) {
  const line = `${new Date().toISOString()} ${JSON.stringify(entry)}\n`;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.appendFileSync(path.join(config.dataDir, 'mail.log'), line);
  } catch (err) {
    console.error('[mail] 写 mail.log 失败:', err.message);
  }
  console.log(`[mail] to=${entry.to} subject=${entry.subject}`);
  if (entry.text) console.log(`[mail] body=${entry.text}`);
}

export async function sendMail({ to, subject, html, text }) {
  if (config.mailDriver === 'directmail') {
    if (!config.aliyunKeyId || !config.aliyunKeySecret) {
      throw new Error('邮件服务未配置（缺少 ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET）');
    }
    return sendViaDirectMail({ to, subject, html, text });
  }
  appendLog({ to, subject, html, text });
  return { ok: true, driver: 'log' };
}

const PURPOSE_TEXT = {
  register: { subject: 'OpenReel 注册验证码', action: '注册账号' },
  reset: { subject: 'OpenReel 找回密码验证码', action: '重置密码' },
};

export async function sendVerificationCode(email, code, purpose) {
  const t = PURPOSE_TEXT[purpose] || PURPOSE_TEXT.register;
  const text = `你的${t.action}验证码是 ${code}，${config.emailCodeTtlMin} 分钟内有效。如非本人操作请忽略本邮件。`;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;line-height:1.6">
  <p>你的${t.action}验证码：</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0">${code}</p>
  <p>${config.emailCodeTtlMin} 分钟内有效。如非本人操作请忽略本邮件。</p>
  <p style="color:#888;font-size:12px;margin-top:24px">OpenReel · openreel.openapp.asia</p>
</div>`;
  return sendMail({ to: email, subject: t.subject, text, html });
}
