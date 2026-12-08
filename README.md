# dsh-qq-offline-alert

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 用的 QQ 掉线监控插件：每隔一段时间检查配置里的 QQ 账号（通过 OneBot HTTP 接口）是否还在线，掉线了发一封邮件，恢复了也发一封。

一台机器上挂多个 QQ（比如多个 SnowLuma 容器）时，每个账号单独判定、单独写信，正文里会带上其余账号当时的情况。

## 它怎么判断“离线”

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

装完在 profile 的 `cordis.patch.yml` 里补账号配置（见下一节），然后重启 dsh（或让插件管理器重新加载一次）。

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
>


## 网页设置

装好以后打开 GUI 的「插件」页，找到 **QQ 掉线邮件提醒**，点进去就是它的设置卡片（这个页面由插件自己的 `client.js` 渲染，挂在 `plugins.bundle.config` 插槽上）。

卡片里配这些，点「保存」立刻生效，不用重启：

| 字段 | 说明 |
| --- | --- |
| 通知发到 | 掉线通知发给谁，多个用逗号分隔 |
| 检查间隔（分钟） | 默认 15，最小 1 |
| 发信账号 | 可选：发信邮箱 + 授权码（+ SMTP 服务器、端口），填了就用它发信 |

设置存在 `~/.dsh/qq-offline-alert-settings.json`（权限 600），优先级高于 cordis 配置里的 `mailTo` / `intervalMinutes`。

## 发信通道：两种来源

发信账号按这个优先级选：

1. **插件页里填的**（推荐，Windows 上没有 msmtp 也能用）：存在 `~/.dsh/qq-offline-alert-mail.json`（权限 600），接口永远不回显授权码，页面上只显示「已配置」。
2. **本机 msmtp 配置**（上面没填时）：读下面列出的文件，装了 msmtp 命令就交给它投递，没装就用内置 SMTP 客户端。

## 本机 msmtp 配置

插件按这个顺序找配置文件，用第一个存在的：

1. 环境变量 `$MSMTPRC`
2. `~/.msmtprc`（Windows 上就是 `C:\Users\<你的用户名>\.msmtprc`）
3. `~/.config/msmtp/config`（遵循 `$XDG_CONFIG_HOME`；Windows 上找 `%APPDATA%\msmtp\config`）
4. `/etc/msmtprc`（仅类 Unix 系统）

Windows 上没有 msmtp 也能用：把下面的配置写进 `C:\Users\<你的用户名>\.msmtprc`，插件会用自带的 SMTP 客户端直接发。注意文件名就叫 `.msmtprc`（开头有个点），用记事本保存时别被存成 `.msmtprc.txt`。

一份最小可用的配置长这样（QQ 邮箱为例，授权码在「设置 → 账号 → 开启 POP3/SMTP 服务」里生成）：

```ini
# ~/.msmtprc
defaults
auth on
tls on
tls_starttls on

account qq
host smtp.qq.com
port 587
user you@qq.com
password 你的授权码
from you@qq.com

account default : qq
```

支持的写法：

- `defaults` 块给后面所有账号当默认值；`account <名字>` 起一个账号，`account <名字> : <父账号>` 继承父账号；
- `account default : <名字>` 指定默认用哪个账号；没写就用文件里第一个；
- 密码可以写 `password`，也可以写 `passwordeval "命令"`（插件会执行命令取密码，适合从密钥环 / 密码管理器拿）；
- 认 `host`、`port`（默认 587）、`user`、`from`、`auth`、`tls`、`tls_starttls` 这些常用键；
- 文件权限建议 `chmod 600 ~/.msmtprc`（Windows 可忽略），里面有明文授权码。

投递方式二选一，插件自动判断：

- 机器上装了 `msmtp` 命令（`PATH` 里有）→ 用 `msmtp -C <配置> -a <账号> -f <发信人> -- <收件人>` 投递，TLS、证书、认证全都交给 msmtp，配置里写什么就是什么；
- 没装 msmtp 也没关系 → 插件把同一份配置解析出来，用自带的零依赖 SMTP 客户端（[`mail.js`](mail.js)）发，支持 465 隐式 TLS 和 587 STARTTLS，AUTH LOGIN / PLAIN 都行。

**没配好通道不影响保存设置**：收件人和检查间隔随时能存，只是掉线时发不出信，页面上会单独提示。「发测试邮件」才会真正走通道。

**没配好通道也不会漏报**：掉线事件会记下 `pending`，等通道配好后的下一轮自动补发。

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

其他可选配置：`retry`（网络抖动重试次数，默认 2）、`retryDelayMs`（默认 8000）、`timeoutSec`（单次请求超时，默认 10）、`stateFile`、`firstCheckDelaySec`（启动后延迟多少秒做第一次检查，默认 60）。

`accessToken` 不写死进配置文件也没关系——它本来就在 SnowLuma 的 `onebot.json` 里，监控每次检查时现读。

## 工具

| 工具 | 作用 |
| --- | --- |
| `qq_alert_status` | 每个账号现在在线/离线、上次检查时间、发信通道扫没扫到 |
| `qq_alert_check` | 立刻检查一轮（不等定时器），真掉线也会发信 |
| `qq_alert_set_notify` | 改收件邮箱和检查间隔 |
| `qq_alert_test_mail` | 走当前 msmtp 通道发一封测试邮件 |

## 行为约定

- 只在**状态变化**时发信：一段掉线只发一封，恢复时再发一封，不会每 15 分钟轰炸。
- 状态存在 `~/.dsh/qq-offline-alert-state.json`（0600），按 `baseUrl` 区分账号；删掉它等于重置记忆，下一轮会把当前所有离线账号当成“刚掉线”信一次。
- 插件进程重启后第一次检查不会误报：状态文件还在，连续离线不会重复发信。
- 邮件正文是纯文本，UTF-8 编码，中文主题和正文都能正常显示。

## License

MIT
