# dsh-qq-offline-alert

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 用的 QQ 掉线监控插件：每隔一段时间检查配置里的 QQ 账号（通过 OneBot HTTP 接口）是否还在线，掉线了发一封邮件，恢复了也发一封。

一台机器上挂多个 QQ（比如多个 SnowLuma 容器）时，每个账号单独判定、单独写信，正文里会带上其余账号当时的情况。

## 它怎么判断"离线"

对每个账号发 `POST {baseUrl}/get_status`，以下任一情况都算离线，并记下原因：

- 请求失败 / 连接被拒（OneBot 服务本身挂了）
- `401` / `403`（accessToken 不对，或该网络已在别处登录）
- 返回的 `retcode` 不为 0
- `data.online === false`（账号被踢下线或没登录）
- `data.good === false`（框架还在，但连接不正常）

在线时顺手调 `get_login_info`，把 QQ 号和昵称缓存进状态文件，写信时用得上。

## 安装

```bash
# 装进当前 profile；dsh plugin 只是把参数转发给 profile 目录下的 pnpm
dsh plugin --profile web add /path/to/dsh-qq-offline-alert
```

装完在 profile 的 `cordis.patch.yml` 里补配置（见下一节），然后重启 dsh（或让插件管理器重新加载一次）。

> **本地开发提示**：用 `link:` 方式挂载时，dsh 是从插件的**真实路径**向上解析 `@deepseek-ai/dsh-tools` 的。插件目录如果不在 profile 的 `node_modules` 树下（比如放在工作区、再用软链挂进 `local-plugins/`），就会报
> `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/dsh-tools'`。
> 让插件自己的 `node_modules` 能解析到它即可，二选一：
>
> ```bash
> # 方式一：软链到 dsh 安装目录里的那一份（版本和宿主严格一致）
> mkdir -p node_modules/@deepseek-ai
> ln -s /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools \
>       node_modules/@deepseek-ai/dsh-tools
> # 方式二：从 npm 装一份（与宿主版本不同时注意兼容）
> npm i @deepseek-ai/dsh-tools
> ```


## 网页设置

装好以后不用碰任何配置文件：打开 GUI 的「插件」页，找到 **QQ 掉线邮件提醒**，点进去就是它的设置卡片（这个页面由插件自己的 `client.js` 渲染，挂在 `plugins.bundle.config` 插槽上）。

卡片里能改四样东西，点「保存」立刻生效，不用重启：

| 字段 | 说明 |
| --- | --- |
| 发信邮箱 | 用哪个 QQ 邮箱发信，例如 `you@qq.com` |
| SMTP 授权码 | 那个邮箱的授权码（不是登录密码）。QQ 邮箱在「设置 → 账号」里开启 SMTP 后生成 |
| 收件邮箱 | 掉线通知发给谁，多个用逗号或换行分开 |
| 检查间隔（分钟） | 默认 15，最小 1 |

保存时插件会先拿这组邮箱和授权码连一次 SMTP；登录通过了才写盘，失败会直接报错、原配置不动。授权码只显示「已设置」，不会回显到页面上。

设置存在 `~/.dsh/qq-offline-alert-settings.json`（权限 600），优先级高于 cordis 配置里的 `mailTo` / `intervalMinutes` 和旧的 `~/.dsh/qq-offline-alert-mail.json`。

## 配置

插件包里的 [`cordis.patch.yml`](cordis.patch.yml) 只放通用默认值，具体账号请在**自己的 profile 层**按 id 覆盖：

```yaml
- id: qq-offline-alert
  name: dsh-qq-offline-alert
  config:
    intervalMinutes: 15          # 检查间隔，分钟
    mailTo: ['you@example.com']  # 收件人，可以多个
    notifyOnRecover: true        # 恢复在线时也发一封
    accounts:
      - label: 一号机
        baseUrl: http://127.0.0.1:3000
        tokenFile: /path/to/onebot.json
      - label: 二号机
        baseUrl: http://127.0.0.1:3001
        accessToken: 直接写token
```

`accounts` 每项字段：

| 字段 | 说明 |
| --- | --- |
| `label` | 显示名，写信和状态里用它 |
| `baseUrl` | OneBot 11 HTTP 接口地址 |
| `tokenFile` | SnowLuma 的 `onebot.json` 路径；按 `baseUrl` 的端口去 `networks.httpServers[].accessToken` 里找 token |
| `accessToken` | 也可以直接写 token，优先于 `tokenFile` |

其他可选配置：`retry`（网络抖动重试次数，默认 2）、`retryDelayMs`（默认 8000）、`timeoutSec`（单次请求超时，默认 10）、`stateFile`、`mailFile`、`firstCheckDelaySec`（启动后延迟多少秒做第一次检查，默认 60）。

`accessToken` 不写死进配置文件也没关系——它本来就在 SnowLuma 的 `onebot.json` 里，监控每次检查时现读。

## 邮件通道

发信是零依赖手写的 SMTP 客户端（[`mail.js`](mail.js)），支持 465 隐式 TLS 和 587 STARTTLS，AUTH LOGIN / PLAIN 都行。

三种配置方式，推荐第一种：

1. 直接在 GUI 的插件设置卡片里填（见上一节）；
2. 让 agent 调用 `qq_alert_set_mail`（会先登录验证授权码，通过了才存，文件权限 600）：

   ```
   qq_alert_set_mail(email: "you@qq.com", authCode: "16位授权码", host: "smtp.qq.com", port: 465)
   ```

3. 直接写文件 `~/.dsh/qq-offline-alert-mail.json`：

   ```json
   { "user": "you@qq.com", "password": "授权码", "host": "smtp.qq.com", "port": 465 }
   ```

   `from` / `fromName` 可选，不写就用 `user` 和「QQ 掉线监控」。

QQ 邮箱要先去「设置 → 账号 → 开启 POP3/SMTP 服务」拿授权码，不是登录密码。

**没配好通道也不会漏报**：掉线事件会记下 `pending`，等通道配好后的下一轮自动补发。

## 工具

| 工具 | 作用 |
| --- | --- |
| `qq_alert_status` | 每个账号现在在线/离线、上次检查时间、邮件通道配没配 |
| `qq_alert_check` | 立刻检查一轮（不等定时器），真掉线也会发信 |
| `qq_alert_set_mail` | 验证并保存 SMTP 授权码 |
| `qq_alert_test_mail` | 发一封测试邮件 |

## 行为约定

- 只在**状态变化**时发信：一段掉线只发一封，恢复时再发一封，不会每 15 分钟轰炸。
- 状态存在 `~/.dsh/qq-offline-alert-state.json`（0600），按 `baseUrl` 区分账号；删掉它等于重置记忆，下一轮会把当前所有离线账号当成"刚掉线"信一次。
- 插件进程重启后第一次检查不会误报：状态文件还在，连续离线不会重复发信。
- 邮件正文是纯文本，UTF-8 编码，中文主题和正文都能正常显示。

## License

MIT
