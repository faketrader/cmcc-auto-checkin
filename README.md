# 中国移动 App 自动签到

GitHub Actions 从 TypeScript 源码构建 [Quantumult X HTTP Backend](https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/quanx-backend.js)、[Scriptable 流量组件](https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/flow-widget.js) 和 [Node CLI](https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/cli.js)。固定链接随发布更新，版本号采用 `0.yyyyMMdd.N`。

## Quantumult X

把脚本地址加入 Quantumult X 配置文件的 `[http_backend]` 段，重载配置并开启 HTTP Backend 和 Tunnel。已有该段时只添加地址行。

```ini
[http_backend]
https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/quanx-backend.js, tag=中国移动自动签到, path=^/checkin/v1/, enabled=true
```

`releases/latest` 是固定链接，以后每次发布新版本都会自动指向最新构建。本机接口地址为 `http://127.0.0.1:9999/checkin/v1`。

建议在脚本地址末尾、逗号前加 `#token=<随机长字符串>`，令牌使用可打印的 ASCII 字符，特殊字符需做 URL 编码。配置后，所有请求都要带 `X-Backend-Token` 或 `Authorization: Bearer <令牌>`。下方命令示例省略了鉴权头。

账号配置和会话保存在 Quantumult X 的 `$prefs` 中。按 [配置示例](config.example.json) 填好本机的 `config.json`，在运行 Backend 的设备上提交。也可以把配置对象放入 `config` 字段，外层用 `account` 指定账号。

```bash
curl -X POST http://127.0.0.1:9999/checkin/v1/config \
  -H 'Content-Type: application/json' \
  --data-binary @config.json

curl http://127.0.0.1:9999/checkin/v1/version
curl http://127.0.0.1:9999/checkin/v1/health
```

首个账号会成为当前账号。提供手机号但未指定账号名时，默认名称为 `phone-手机尾号`。尾号相同的号码要用不同的 `account`。同名账号只能更新原号码的配置。查询时可用 `?account=main` 选定账号，`GET /config` 只返回手机号尾号和脱敏后的凭证摘要。

配置字段沿用原工程，示例见 `config.example.json`。主要字段如下。

| 字段 | 用途 |
| --- | --- |
| `phone`、`app_token` | 手机号与 App 票据，主签到必填 |
| `province_code`、`city_code` | 活动省份、城市编码 |
| `activity_id`、`channel_id` | 主签到活动入口 |
| `session_template` | `autoLogin` 请求模板，用于自动现签会话 |
| `jwt` | 可选的长期引导凭证 |
| `coc3_ticket`、`coc3_channel`、`coc3_wtac` | AI 豆苗养成记配置，通常无需手填 ticket |
| `fee_session_cookie`、`fee_prov_code` | 话费余额查询会话与省编码 |
| `serverchan_sendkey`、`bark_url` | 外部推送 |
| `quanx_notify` | 设为 `true` 时同时调用 Quantumult X 本地通知 |
| `network_policy` | 可选的 `$task.fetch` 策略名，例如 `direct` |

## 接口

以下路径都接在 `/checkin/v1` 后。业务请求用 `POST` 发送 JSON 对象，无参数时发送 `{}`。Quantumult X 未提供请求方法时，空请求按 `GET` 处理。查看 `GET /version` 可确认当前加载的版本，`GET /health` 返回运行环境和账号数量。

运行结果包含 `ok`、`rc`、`summary`、`lines`、`data`、`logs` 和耗时 `duration_ms`（兼容 `durationMs`）。HTTP 200 时也需检查 `ok`。参数错误返回 400，令牌错误返回 401，访问被拒返回 403，路径或指定账号不存在返回 404，请求方法不匹配返回 405，账号冲突返回 409。上游网络错误可能返回 502。

| 路径 | 请求体示例 | 行为 |
| --- | --- | --- |
| `/config`、`/accounts` | 配置对象或 `{"account":"main","config":{"phone":"15100000000"}}` | 保存账号配置，`GET` 查看脱敏状态，`DELETE /accounts?account=main` 删除配置 |
| `/accounts/delete` | `{"account":"main"}` | 用 `POST` 删除指定账号配置，保留按手机号保存的会话和快照 |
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
| `/fee` | `{}` | 查询实时话费和余额，只需要 `phone` 和有效的 `fee_session_cookie` |
| `/flow` | `{"dry_run":false,"force":false}` | 查询套餐余量、记账、推送并保存快照 |
| `/liaoning` | `{"dry_run":true}` | 辽宁移动充值先领券活动 |

`/sign`、`/daily` 接受布尔开关 `claim` 或 `no_claim`、`tasks`、`games`、`wed`、`seed`、`gold`，以及随机延迟上限 `delay`（秒）。也可用 `POST /run/sign` 或向 `POST /run` 发送 `{"task":"sign","dry_run":true}`。内嵌的 `config` 只覆盖本次运行的对应字段。运行开关放在外层，不能同时在 URL 和请求体中指定相同参数。

`dry_run: true` 仍会登录、刷新必要的会话并查询活动状态，跳过签到、补签、领奖、抽奖、兑换和推送。流量预演也不会写入快照。仅需离线检查时使用 `GET /self-test`。

### 会话

HAR 可直接提交，也可放在 `har` 字段中。抓包包含多个号码时，用 `phone` 或已绑定的 `account` 选定号码。指定账号导入时，默认将模板一并保存到该账号。

```bash
curl -X POST http://127.0.0.1:9999/checkin/v1/session/import \
  -H 'Content-Type: application/json' \
  --data-binary @capture.har

curl -X POST http://127.0.0.1:9999/checkin/v1/session/refresh \
  -H 'Content-Type: application/json' \
  -d '{}'

curl -X POST http://127.0.0.1:9999/checkin/v1/session/show \
  -H 'Content-Type: application/json' \
  -d '{}'
```

`/session/refresh` 成功后会更新匹配账号的 `app_token`，返回的 `data.config_persisted` 表示是否已写回。单独导入的会话也可用 `phone` 或无冲突的 `tail` 查询和续期。导出原始模板的 `GET /session/template` 要求先配置 Backend 访问令牌并通过鉴权。

会话复用窗口为 8 小时，自动续期间隔至少 10 分钟。命中 `214100`、`214103`、`233031`、`213245` 后进入对应静默期，连续三次判定会话失效后退避 6 小时。

### 流量组件

Scriptable 组件固定链接为：

```text
https://github.com/faketrader/cmcc-auto-checkin/releases/latest/download/flow-widget.js
```

先运行 `POST /flow` 生成快照。北京时间 00:00 至 07:00 默认跳过刷新，需立即查询时传 `{"force":true}`。组件只读取快照。`GET /flow?tail=9819` 返回原始快照，追加 `&envelope=1` 或使用 `GET /flow/latest?tail=9819` 可查看时间索引。`snapshot` 参数接受索引中的毫秒时间戳。

| 组件参数 | 读取方式 |
| --- | --- |
| `9819` | 按尾号访问本机 Backend，网络不可用时读取 iCloud 快照或本地缓存 |
| `9819#token=<令牌>` | 通过 `X-Backend-Token` 请求头发送令牌 |
| `9819@http://127.0.0.1:9999/checkin/v1/flow?account=main#token=<令牌>` | 指定账号，断网时只读取该账号的缓存 |
| `9819_a2` | 直接读取 Node CLI 写入 iCloud 的同尾号第二个号码的快照 |

令牌无效、尾号冲突或账号不存在时，组件显示对应错误，避免展示其他账号的数据。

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

下载单文件后可直接运行 `node cli.js --help`。原 `cmcc_*.py` 命令对应 `node dist/cli.js sign|wed|rate|seed|gold|seckill|fee|flow|liaoning`，`cmcc_session.py` 对应 `node dist/cli.js session`。用 `--config` 指定配置文件，`CMCC_STATE_DIR` 可指定状态目录。

默认状态目录为工程根目录，单独下载时为脚本所在目录。第一个号码沿用 `.cmcc_session_9819.json` 等原文件名。同尾号后续号码使用 `9819_a2`、`9819_a3` 等后缀。迁移时请一并保留记录对应关系的 `.cmcc_backend_state.json`。本机用 Node 刷新组件时，将 `flow-widget.js` 放在 `cli.js` 旁，确保 Scriptable 的 iCloud 目录已存在。

## 定时运行

`.github/workflows/cmcc.yml` 使用新版 Node CLI 执行原有签到、周三充值日、评价有礼、AI 豆兑券和假期秒杀计划任务，继续读取 `CMCC_APP_TOKEN`、`CMCC_PHONE`、`CMCC_SESSION_TEMPLATE` 等 Secrets。

在 Quantumult X 本机可用快捷指令或 Scriptable 定时调用 `/sign`、`/wed` 等接口。活动时间按北京时间处理，`at` 接受 `HH:MM` 或 `HH:MM:SS`。等待场次期间需要保持请求和 Tunnel 可用。场次为空或已全部结束时跳过，遇到兑换结果不明时停止重试。

## 版本发布

`.github/workflows/release.yml` 在默认分支推送后计算版本。`version.json` 指定主版本号 `0`，日期使用 UTC，`N` 每天从 1 开始，按当天已有的合规标签取最大值加 1。工作流执行类型检查、构建和回归测试，上传 Actions 产物，仅为默认分支当前提交创建 Release。

发布后，CI 从固定链接下载所有脚本，逐字节核对本次构建。当前版本见 [Latest Release](https://github.com/faketrader/cmcc-auto-checkin/releases/latest)。需要固定历史版本时，将下方的 `<版本号>` 替换为对应标签。

```text
https://github.com/faketrader/cmcc-auto-checkin/releases/download/<版本号>/quanx-backend.js
```

## 数据边界

HTTP Backend 只在 Quantumult X 本机监听，不应通过端口映射或反向代理公开到公网。凭证保存在 Quantumult X `$prefs`，应用不会对 `$prefs` 内容做额外加密，设备备份与数据库访问应按凭据级别保护。`config.example.json` 中的值全部是占位数据。

业务请求和动态跳转地址仅允许 HTTPS。脚本拒绝非公网 IP 字面量和已知本地主机名，跨站跳转会移除认证头。请使用可信的推送服务地址。构建发布流程不读取业务账号 Secret。

## 免责声明

本项目仅用于学习、研究与个人账号的自动化管理。请遵守中国移动相关服务条款，控制运行频率，不要用于批量注册、绕过风控或交易套利。账号限制、奖励规则和活动接口可能由运营方随时调整。
