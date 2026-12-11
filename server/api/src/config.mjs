/**
 * 运行时配置：全部来自环境变量，缺省值面向「单机小规模」场景。
 * 部署方式与 openreel-upload 一致：systemd + docker run，env 文件 /srv/openreel/api/api.env。
 */

const env = process.env;
const int = (name, def) => {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

export const config = {
  port: int('PORT', 8100),
  dataDir: env.DATA_DIR || '/data',
  dbPath: env.DB_PATH || '', // 由 dataDir 推导，见下
  // 服务端版本号，写进 /api/health，方便确认线上跑的是哪份代码
  version: env.API_VERSION || '0.1.0',

  // 邮件
  mailDriver: (env.MAIL_DRIVER || 'log').toLowerCase(), // log | directmail
  mailFrom: env.MAIL_FROM || 'OpenReel <no-reply@openapp.asia>',
  mailFromAddress: env.MAIL_FROM_ADDRESS || 'no-reply@openapp.asia',
  mailEndpoint: env.MAIL_ENDPOINT || 'https://dm.aliyuncs.com/',
  aliyunKeyId: env.ALIYUN_ACCESS_KEY_ID || '',
  aliyunKeySecret: env.ALIYUN_ACCESS_KEY_SECRET || '',

  // 管理员口令（仅 tailnet 可达），未配置则管理接口一律 503
  adminToken: env.ADMIN_TOKEN || '',

  // 业务参数
  trialDays: int('TRIAL_DAYS', 7),
  trialDeviceWindowDays: int('TRIAL_DEVICE_WINDOW_DAYS', 30),
  deviceLimitMember: int('DEVICE_LIMIT_MEMBER', 5),
  deviceLimitFree: int('DEVICE_LIMIT_FREE', 1),
  accessTtlMin: int('ACCESS_TTL_MIN', 30),
  refreshTtlDays: int('REFRESH_TTL_DAYS', 90),
  emailCodeTtlMin: int('EMAIL_CODE_TTL_MIN', 10),
  emailCodeResendSec: int('EMAIL_CODE_RESEND_SEC', 60),
  deviceCodeTtlSec: int('DEVICE_CODE_TTL_SEC', 600),

  // 设备指纹哈希用的盐（多实例部署时必须一致；单机也建议设置）
  fingerprintPepper: env.FINGERPRINT_PEPPER || 'openreel-default-pepper',

  // 反代后取真实 IP
  trustProxy: env.TRUST_PROXY !== '0',
};

config.dbPath = env.DB_PATH || `${config.dataDir}/openreel.db`;
export const isProd = env.NODE_ENV === 'production';
