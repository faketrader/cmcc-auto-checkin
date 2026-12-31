# 中国移动 App 自动签到

这个分支把原工程完整迁移为 TypeScript。GitHub Actions 会构建 Quantumult X 可加载的 HTTP Backend、Scriptable 流量组件和 Node CLI，并发布固定下载链接。版本号采用 `major.yyyyMMdd.N`。

## Quantumult X

把下面一行加入 Quantumult X 配置文件的 `[http_backend]` 段，然后重载配置并确认已开启 HTTP Backend 与 Tunnel。

```ini
[http_backend]
https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/quanx-backend.js, tag=中国移动自动签到, path=^/checkin/v1/, enabled=true
```

`releases/latest` 是固定链接，以后每次发布新版本都会自动指向最新构建。本机接口地址为 `http://127.0.0.1:9999/checkin/v1`。

需要访问令牌时，在脚本链接后加 `#token=随机长字符串`，令牌不会作为 URL 发送给 GitHub。每个请求带 `X-Backend-Token` 或 `Authorization: Bearer <令牌>`。Node CLI 对应环境变量为 `CMCC_BACKEND_TOKEN`。

接口和凭证保存在 Quantumult X 的 `$prefs` 中，键带有独立前缀。先把配置文件提交给 Backend。直接上传 `config.json` 或提交 `{"account":"main","config":{...}}` 都可以。

```bash
curl -X POST http://127.0.0.1:9999/checkin/v1/config \
  -H 'Content-Type: application/json' \
  --data-binary @config.json

curl http://127.0.0.1:9999/checkin/v1/version
curl http://127.0.0.1:9999/checkin/v1/health
```

首次提交的账号会成为当前账号。请求体未带 `account` 且 `config.json` 未设置账号名时，账号名为 `phone-手机尾号`。`GET /config` 只返回脱敏摘要，token、Cookie、JWT、session template、推送密钥均以 `*_configured` 和 `*_masked` 展示。

配置字段沿用原工程，示例见 `config.example.json`。主要字段如下。

| 字段 | 用途 |
| --- | --- |
| `phone`、`app_token` | 手机号与 App 票据，主签到必填 |
| `province_code`、`city_code` | 活动省市场编码 |
| `activity_id`、`channel_id` | 主签到活动入口 |
| `session_template` | `autoLogin` 请求模板，用于自动现签会话 |
| `jwt` | 可选的长期引导凭证 |
| `coc3_ticket`、`coc3_channel`、`coc3_wtac` | AI 豆苗养成记配置，通常无需手填 ticket |
| `fee_session_cookie`、`fee_prov_code` | 话费余额查询会话与省编码 |
| `serverchan_sendkey`、`bark_url` | 外部推送 |
| `quanx_notify` | 设为 `true` 时同时调用 Quantumult X 本地通知 |
| `network_policy` | 可选的 `$task.fetch` 策略名，例如 `direct` |

## 接口

所有业务接口采用 `POST`，请求体为 JSON，响应统一包含 `ok`、`rc`、`summary`、`lines`、`data`、`logs` 和 `duration_ms`。业务未成功时接口仍返回 HTTP 200，`ok` 为 `false`。字段错误返回 400，未知路径返回 404。

| 路径 | 请求体示例 | 行为 |
| --- | --- | --- |
| `/config`、`/accounts` | 配置对象或 `{"account","config"}` | 保存账号配置，`GET` 查看脱敏状态，`DELETE` 删除 |
| `/active` | `{"account":"main"}` | 切换默认账号 |
| `/sign` | `{"dry_run":true}` | 签到、领累计奖励，可叠加拓展任务 |
| `/daily` | `{}` | 按原每日任务组合运行签到、AI 豆任务、拓展、拼图、豆苗和兑券 |
| `/wed` | `{"dry_run":false}` | 周三充值日任务、拼图和领券 |
| `/wed` | `{"seckill":true,"dry_run":true}` | 周三充值日秒杀，支持 `at`、`lead`、`interval`、`max_attempts`、`force` |
| `/rate` | `{"exchange":"auto"}` | 满分评价与评价币兑换 |
| `/seed` | `{"dry_run":true}` | AI 豆苗签到、任务和阳光值领取 |
| `/seed` | `{"check_auth":true}` | 只验证豆苗凭证 |
| `/gold` | `{"dry_run":false}` | 按 5 元、2 元、1.5 元、1 元顺序顶格兑券 |
| `/seckill` | `{"once":true}` | 签到有礼假期秒杀，支持 `at`、`interval`、`lead`、`max_attempts` |
| `/fee` | `{}` | 查询实时话费和余额 |
| `/flow` | `{"dry_run":false,"force":false}` | 查询套餐余量、记账、推送并保存快照 |
| `/liaoning` | `{"dry_run":true}` | 辽宁移动充值先领券活动 |

`/sign`、`/daily` 接受布尔开关 `claim` 或 `no_claim`、`tasks`、`games`、`wed`、`seed`、`gold`，以及启动随机延迟 `delay`。每个业务路径也可写成 `/run/sign`、`/run/wed` 等形式。请求体直接内嵌 `config` 时，该次运行使用提交的配置，缓存按手机号和账号隔离。

### 会话

HAR 可直接提交，也可放在 `har` 字段中。

```bash
curl -X POST http://127.0.0.1:9999/checkin/v1/session/import \
  -H 'Content-Type: application/json' \
  --data-binary @capture.har

curl -X POST http://127.0.0.1:9999/checkin/v1/session/refresh \
  -H 'Content-Type: application/json' \
  -d '{"force":true}'

curl -X POST http://127.0.0.1:9999/checkin/v1/session/show \
  -H 'Content-Type: application/json' \
  -d '{}'
```

`/session/refresh` 成功后会更新已保存账号的 `app_token`。`/session/template` 会返回原始会话模板，只在本地配置迁移时使用。会话复用窗口为 8 小时，最短现签间隔为 10 分钟。命中 `214100`、`214103`、`233031`、`213245` 后进入对应静默期，连续三次判定会话失效后退避 6 小时。

### 流量组件

Scriptable 组件固定链接为：

```text
https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/flow-widget.js
```

组件会优先请求 `http://127.0.0.1:9999/checkin/v1/flow?tail=<尾号>`，成功后写入 Scriptable 本地缓存。Backend 不可用时，组件依次读取 iCloud 中最新的轮转快照、固定文件名快照和本地缓存。小号、中号、大号布局、深色模式、流量环、套餐顺序、副标题和最近失效或用完提示均按原组件保留。

组件参数默认填手机尾号，例如 `9819`。需要指定其他 Backend 地址时填写 `9819@http://127.0.0.1:9999/checkin/v1/flow`；启用访问令牌时在地址后追加 `#token=<令牌>`，例如 `9819@http://127.0.0.1:9999/checkin/v1/flow#token=随机长字符串`，组件会通过 `X-Backend-Token` 请求头发送，令牌不进入请求 URL。`GET /flow?tail=9819` 返回原始快照，`GET /flow?tail=9819&envelope=1` 额外返回快照时间索引。

## 本地构建

```bash
npm ci
npm run verify
node dist/cli.js --version
node dist/cli.js self-test
```

构建产物包括：

- `dist/quanx-backend.js`：Quantumult X HTTP Backend 单文件包，使用 `$request`、`$task.fetch`、`$prefs`、`$notify` 和 `$done`。
- `dist/flow-widget.js`：Scriptable 流量组件。
- `dist/cli.js`：Node 20 及以上可运行的 CLI 与本地文件适配器。

Node CLI 保留原脚本的参数和磁盘状态文件。原 `cmcc_*.py` 命令对应 `node dist/cli.js sign|wed|rate|seed|gold|seckill|fee|flow|liaoning`，`cmcc_session.py` 对应 `node dist/cli.js session`。状态文件继续按手机尾号保存在根目录，例如 `.cmcc_jwt_cache_9819.json` 和 `.cmcc_session_9819.json`。`config.json` 与状态文件已被 `.gitignore` 忽略。

## 定时运行

`.github/workflows/cmcc.yml` 使用新版 Node CLI 执行原有签到、周三充值日、评价有礼、AI 豆兑券和假期秒杀计划任务，继续读取 `CMCC_APP_TOKEN`、`CMCC_PHONE`、`CMCC_SESSION_TEMPLATE` 等 Secrets。

在 Quantumult X 本机可直接用快捷指令、Scriptable 或支持点对点 HTTP 的工具定时调用 `/sign`、`/wed` 等接口。周三秒杀和签到有礼秒杀会保持请求直到等待结束。

## 版本发布

`.github/workflows/release.yml` 在每次推送到默认分支时计算 `major.yyyyMMdd.N`，日期使用 UTC，`N` 从当天已有标签的最大值递增。工作流先执行类型检查、构建与测试，再上传 Actions 产物并创建同名 Release 标签。

当前版本为 `0.20261231.2`。固定链接始终下载最新版本，历史版本可使用：

```text
https://github.com/faketrader/cmcc-auto-checkin/releases/download/0.20261231.2/quanx-backend.js
```

Release 资产还包括同版本的 `flow-widget.js` 与 `cli.js`。`version.json` 保存主版本号，后续切换大版本时修改该文件。

## 数据边界

HTTP Backend 只在 Quantumult X 本机监听，不应通过端口映射或反向代理公开到公网。凭证保存在 Quantumult X `$prefs`，应用不会对 `$prefs` 内容做额外加密，设备备份与数据库访问应按凭据级别保护。`config.example.json` 中的值全部是占位数据。

动态跳转地址仅允许 HTTPS，IP 直填、回环、内网和云元数据地址会在发起请求前拒绝。HAR、手机号和票据只从本机读取或通过接口提交，发布工作流不读取任何账号 Secret。

## 免责声明

本项目仅用于学习、研究与个人账号的自动化管理。请遵守中国移动相关服务条款，控制运行频率，不要用于批量注册、绕过风控或交易套利。账号限制、奖励规则和活动接口可能由运营方随时调整。
