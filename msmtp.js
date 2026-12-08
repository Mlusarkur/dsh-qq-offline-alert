// msmtp.js — 从本机的 msmtp 配置里读发信参数
//
// 插件自己不再保存发信邮箱 / 授权码 / SMTP 地址，而是认 msmtp 的标准配置文件：
//   $MSMTPRC → ~/.msmtprc → ~/.config/msmtp/config → /etc/msmtprc
// 文件里支持 `defaults` 块、`account` 块（含 `account x : y` 继承）和
// `account default : x` 选默认账号；密码可以是 password 或 passwordeval。
//
// 本机装了 msmtp 命令时直接用它投递（最省事，认证细节都交给 msmtp）；
// 没装也没关系，把同一份配置解析出来用内置 SMTP 客户端发。
import { access, constants, readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const isWindows = process.platform === 'win32'

/** 配置文件的查找顺序，先找到先用 */
export function configCandidates() {
  const home = homedir()
  const list = []
  if (process.env.MSMTPRC) list.push(process.env.MSMTPRC)
  list.push(join(home, '.msmtprc'))
  if (isWindows) {
    // Windows 没有 msmtp 的标准位置，用户主目录下的 .msmtprc 就是主入口；
    // 额外的 %APPDATA%\msmtp\config 只是给装了 msmtp 的人留个口子
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    list.push(join(appData, 'msmtp', 'config'))
  } else {
    list.push(join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'msmtp', 'config'))
    list.push('/etc/msmtprc')
  }
  return list
}

/** 给用户看的「该把配置文件放哪」的路径（Windows 是完整路径，类 Unix 用 ~） */
export function primaryConfigPath() {
  if (isWindows) return join(homedir(), '.msmtprc')
  return '~/.msmtprc'
}


async function exists(path) {
  try {
    await access(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/** 找到第一个可读的 msmtp 配置文件；都没有时返回空字符串 */
export async function locateConfig() {
  for (const path of configCandidates()) {
    if (await exists(path)) return path
  }
  return ''
}

/** 在 PATH 里找 msmtp 可执行文件；找不到返回空字符串 */
export async function locateBinary() {
  // Windows 的 PATH 用分号分隔，可执行文件带 .exe/.cmd 后缀
  const sep = isWindows ? ';' : ':'
  const names = isWindows ? ['msmtp.exe', 'msmtp.cmd', 'msmtp.bat', 'msmtp'] : ['msmtp']
  for (const dir of String(process.env.PATH || '').split(sep).filter(Boolean)) {
    for (const name of names) {
      const path = join(dir, name)
      if (await exists(path)) return path
    }
  }
  return ''
}

/**
 * 解析 msmtp 配置文本。
 * 返回 { defaults, accounts, defaultAccount }：
 *   defaults       没写进 account 块的全局键值
 *   accounts       [{ name, parent, options }]
 *   defaultAccount `account default : x` 里的 x
 */
export function parseConfig(text) {
  const defaults = {}
  const accounts = []
  const byName = new Map()
  let current = null
  let defaultAccount = ''

  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()

    if (key === 'account') {
      const inherit = /^(.*?)\s*:\s*(.+)$/.exec(value)
      if (inherit) {
        const name = inherit[1].trim()
        const target = inherit[2].trim()
        if (name === 'default') {
          defaultAccount = target
          continue
        }
        current = { name, parent: target, options: {} }
      } else {
        current = { name: value.split(/\s+/)[0], parent: '', options: {} }
      }
      accounts.push(current)
      if (current.name) byName.set(current.name, current)
      continue
    }

    if (key === 'defaults') {
      current = null
      continue
    }

    if (!current) {
      defaults[key] = unquote(value)
      continue
    }
    current.options[key] = unquote(value)
  }

  return { defaults, accounts, byName, defaultAccount }
}

/** 把 defaults + 账号继承链合并成一份实际生效的键值 */
function effectiveOptions(parsed, account) {
  const merged = { ...parsed.defaults }
  const seen = new Set()
  const chain = []
  let cursor = account
  while (cursor && !seen.has(cursor.name)) {
    seen.add(cursor.name)
    chain.unshift(cursor)
    cursor = cursor.parent ? parsed.byName.get(cursor.parent) : null
  }
  for (const item of chain) Object.assign(merged, item.options)
  return merged
}

/** msmtp 允许值带引号，比如 passwordeval "cmd --flag x"，去掉外层成对引号 */
function unquote(value) {
  const text = String(value)
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    return text.slice(1, -1)
  }
  return text
}

function onOff(value, fallback) {
  if (value === undefined) return fallback
  return !/^(off|no|false|0)$/i.test(String(value).trim())
}

/** passwordeval 是条命令，跑一下拿密码 */
async function evalPassword(command) {
  // Windows 上没有 /bin/sh，用 cmd.exe 执行同一条命令
  const [file, args] = isWindows
    ? [process.env.ComSpec || 'cmd.exe', ['/c', String(command)]]
    : ['/bin/sh', ['-c', String(command)]]
  const { stdout } = await execFileAsync(file, args, { timeout: 15000 })
  return String(stdout).replace(/\r?\n$/, '')
}

/**
 * 读出当前生效的发信配置。
 * 返回：
 *   found        找到配置文件了吗
 *   configPath   配置文件路径
 *   account      用的账号名
 *   binary       msmtp 命令路径（空 = 没装，用内置 SMTP 发）
 *   host/port/user/password/from
 *   secure       是否直连 TLS（465 那种；false 表示 STARTTLS 或明文）
 *   tls/starttls/auth/fromName
 *   error        配置不完整时的说明
 */
export async function resolveMailer() {
  const configPath = await locateConfig()
  const binary = await locateBinary()
  if (!configPath) {
    return {
      found: false,
      configPath: '',
      binary,
      candidates: configCandidates(),
      error: isWindows
        ? `没找到 msmtp 配置文件（${primaryConfigPath()}）`
        : '没找到 msmtp 配置文件（~/.msmtprc 或 /etc/msmtprc）',
    }
  }

  let parsed
  try {
    parsed = parseConfig(await readFile(configPath, 'utf8'))
  } catch (error) {
    return { found: true, configPath, binary, error: `读不了 ${configPath}：${error?.message || error}` }
  }

  const chosen =
    parsed.accounts.find((item) => item.name === parsed.defaultAccount) ||
    parsed.accounts[0] ||
    null
  const options = effectiveOptions(parsed, chosen)
  const host = String(options.host || '').trim()
  const port = Number(options.port) || 587
  const user = String(options.user || '').trim()
  const from = String(options.from || user).trim()
  const tls = onOff(options.tls, false)
  const starttls = onOff(options.tls_starttls, tls)
  const auth = onOff(options.auth, true)

  let password = String(options.password || '')
  if (!password && options.passwordeval) {
    try {
      password = await evalPassword(options.passwordeval)
    } catch (error) {
      return {
        found: true,
        configPath,
        binary,
        account: chosen?.name || '',
        host,
        port,
        user,
        from,
        error: `passwordeval 执行失败：${error?.message || error}`,
      }
    }
  }

  const missing = []
  if (!host) missing.push('host')
  if (!from) missing.push('from（或 user）')
  if (auth && !password) missing.push('password 或 passwordeval')

  return {
    found: true,
    configPath,
    binary,
    account: chosen?.name || '',
    host,
    port,
    user,
    password,
    from,
    secure: tls && !starttls,
    tls,
    starttls,
    auth,
    fromName: String(options.from_name || 'QQ 掉线监控'),
    error: missing.length ? `msmtp 配置缺少：${missing.join('、')}` : '',
  }
}
