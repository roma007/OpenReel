# OpenReel API（账号 / 会员 / 云同步）

零运行时依赖（只用 Node 内置模块 + `node:sqlite`），部署在自有服务器 `openreel.openapp.asia` 上，
与现有 `openreel-upload` 服务同一种模式：**systemd + docker run + 代码只读挂载**，服务器上不装 npm 包。

## 目录

```
src/
  main.mjs     入口（路由装配、健康检查、/authorize 设备码页）
  config.mjs   环境变量
  db.mjs       SQLite 建库 + 迁移（PRAGMA user_version）
  http.mjs     极简路由 / JSON / CORS / 限流
  crypto.mjs   scrypt 密码、令牌哈希、激活码/设备码生成
  mail.mjs     邮件发送（log / 阿里云 DirectMail）
  auth.mjs     注册、登录、刷新、找回、设备码、设备管理、兑换、注销
  admin.mjs    运营后台（发码 / 查用户 / 开通 / 踢设备 / 统计）
scripts/
  backup.mjs   VACUUM INTO 备份 + 保留 14 份
test/
  api.test.mjs 接口自测（10 项，进程内起服务，不依赖外网）
```

## 本地自测

```bash
cd server/api
node --experimental-sqlite --test test/api.test.mjs
```

覆盖：发码 → 注册（自动 7 天试用）→ 登录 → 刷新 → 设备上限 → 激活码兑换 →
TV 设备码登录 → 找回密码 → 注销 → 管理员鉴权。

## 部署

```bash
# 在本仓库根目录，走 Tailscale 连服务器
bash scripts/deploy-api.sh
```

脚本会：rsync 代码到 `/srv/openreel/api/app`、首次生成 `/srv/openreel/api/api.env`
（`ADMIN_TOKEN` / `FINGERPRINT_PEPPER` 随机生成，权限 600）、安装 systemd unit 与每日备份 timer、
安装 nginx 配置（`/srv/nginx/conf.d/openreel.conf`）并 reload、做健康检查。

## 线上位置

| 项 | 值 |
|---|---|
| 服务 | systemd `openreel-api.service`（容器名 `openreel-api`，仅监听 `127.0.0.1:8100`） |
| 代码 | `/srv/openreel/api/app`（只读挂载） |
| 数据 | `/srv/openreel/api/data/openreel.db`（SQLite WAL） |
| 备份 | `/srv/openreel/api/data/backups/`，每天 04:20，保留 14 份 |
| 配置 | `/srv/openreel/api/api.env`（600） |
| 公开接口 | `https://openreel.openapp.asia/api/*` |
| 后台接口 | `/api/admin/*`：nginx 只放行 Tailscale 网段 100.64.0.0/10 与回环，应用层再校验 `X-Admin-Token` |

日志：`sudo journalctl -u openreel-api -f`。

## 后台调用方式（Tailscale）

公网域名解析到公网 IP，nginx 看到的是公网来源，会被 `/api/admin/` 的 allow 规则拒绝；
管理时用 `--resolve` 强制走 Tailscale 内网 IP：

```bash
TOKEN=$(ssh quizgo "grep ^ADMIN_TOKEN= /srv/openreel/api/api.env | cut -d= -f2")
curl --resolve openreel.openapp.asia:443:100.65.110.80 \
  https://openreel.openapp.asia/api/admin/stats -H "x-admin-token: $TOKEN"
```

常用：

```bash
# 批量发码（30 天 × 10 张）
curl --resolve openreel.openapp.asia:443:100.65.110.80 -X POST \
  https://openreel.openapp.asia/api/admin/codes \
  -H "x-admin-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"count":10,"days":30,"note":"首发"}'

# 手动开通/续期
curl --resolve ... -X POST https://openreel.openapp.asia/api/admin/users/<userId>/grant \
  -H "x-admin-token: $TOKEN" -H 'content-type: application/json' -d '{"days":30}'
```

## 邮件

默认 `MAIL_DRIVER=log`：验证码写 `/srv/openreel/api/data/mail.log` 和 systemd journal，
适合联调。要真实发信：

1. 阿里云「邮件推送 DirectMail」创建发信地址 `no-reply@openapp.asia`，完成域名验证（SPF/DKIM）；
2. 在 `api.env` 里改 `MAIL_DRIVER=directmail` 并填 `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET`；
3. `sudo systemctl restart openreel-api`，用 `sudo journalctl -u openreel-api` 看发信结果。

## 接口清单（P1）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| POST | `/api/auth/send-code` | 发注册/找回验证码（`purpose=register\|reset`） |
| POST | `/api/auth/register` | 邮箱+密码+验证码注册，自动发 7 天试用 |
| POST | `/api/auth/login` | 登录（带 device 信息） |
| POST | `/api/auth/refresh` | 刷新令牌（轮换 refresh） |
| POST | `/api/auth/logout` | 退出当前设备 |
| POST | `/api/auth/reset-password` | 验证码重置密码（吊销全部会话） |
| POST | `/api/auth/device-code` | TV 申请设备码 |
| GET | `/api/auth/device-code/:code` | TV 轮询（批准后返回一次令牌） |
| POST | `/api/auth/device-code/approve` | 手机/桌面批准设备码 |
| GET | `/api/me` | 当前账号 + 会员 + 设备列表 |
| DELETE | `/api/me` | 注销账号（校验密码，清同步数据） |
| GET | `/api/devices` / DELETE `/api/devices/:id` | 设备管理 |
| POST | `/api/codes/redeem` | 兑换激活码 |
| GET/POST | `/api/admin/*` | 运营后台（见上） |

同步接口（`/api/sync/push|pull`）在 P3 接入，表结构已就绪（`sync_records` / `user_revs` / `media_stubs`）。

## 技术取舍记录

- **SQLite 而非 PostgreSQL**：目标机 1.6GB 内存，已有 quizgo 的 PG+Redis+API 常驻，
  实测本服务常驻 22MB；用户数据每账号 30~150KB，单机远未到 SQLite 瓶颈。
  将来要迁 PG，只需替换 `db.mjs` 与 `auth/admin` 里的 SQL 方言细节。
- **不使用 JWT 库**：access/refresh 都是随机串，库里存 sha256，撤设备=revoke session，立即生效。
- **不使用 bcrypt**：`node:crypto` 的 scrypt 已足够，避免服务器装原生模块。
- **`node:sqlite` 仍是实验特性**：启动需 `--experimental-sqlite`（Dockerfile/unit 已带）。
  Node 22 的 API 已稳定可用；升级到 Node 24 后可去掉该 flag。
