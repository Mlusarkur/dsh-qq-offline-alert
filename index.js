// dsh-qq-offline-alert — 定时检查本机挂载的 QQ 账号，掉线就发邮件
//
// 判断在线靠 OneBot 11 的 HTTP 接口（SnowLuma 容器默认开在 127.0.0.1:300x）：
//   POST {baseUrl}/get_status     → {"status":"ok","retcode":0,"data":{"online":true,"good":true}}
//   POST {baseUrl}/get_login_info → {"status":"ok","retcode":0,"data":{"user_id":...,"nickname":"..."}}
// 连接失败、超时、HTTP 401、retcode 非 0、online=false 都按「离线/不可用」处理，
// 因为从这个服务器看过去，QQ 已经不在线了。
//
// 发信走自带的 SMTP 客户端（mail.js）。发信邮箱、授权码、收件人、检查间隔都可以在
// 网页的插件页里填，存进 ~/.dsh/qq-offline-alert-settings.json（权限 600），
// 保存即生效；cordis.patch.yml 里的同名项只作为初始默认值。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname } from 'node:path'
import { sendMail, verifySmtp } from './mail.js'

export const name = 'qq-offline-alert'
export const inject = ['tools', 'systemPrompt']

const DEFAULTS = {
  intervalMinutes: 15,
  firstCheckDelaySec: 60,
  accounts: [],
  mailTo: [],
  notifyOnRecover: true,
  retry: 2,
  retryDelayMs: 8000,
  timeoutSec: 10,
  stateFile: '~/.dsh/qq-offline-alert-state.json',
  mailFile: '~/.dsh/qq-offline-alert-mail.json',
  // 网页里填的设置存这里（旧的 mailFile 仍然读，兼容早先配好的授权码）
  settingsFile: '~/.dsh/qq-offline-alert-settings.json',
}

const MAX_INTERVAL_MINUTES = 1440
const MAX_BODY_BYTES = 64 * 1024

const TEXT_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

function fmtTime(ts) {
  if (!ts) return '—'
  try {
    return TEXT_TIME.format(new Date(ts)).replace(/\//g, '-')
  } catch {
    return String(ts)
  }
}

function expand(path) {
  return String(path).replace(/^~(?=$|\/)/, homedir())
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function intOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

const textOut = () => ({
  schema: { type: 'string' },
  render: (_a, v) => [{ type: 'text', text: String(v) }],
})

function normalizeAccounts(list) {
  return (Array.isArray(list) ? list : [])
    .map((item, index) => {
      if (typeof item === 'string') {
        return { label: `QQ-${index + 1}`, baseUrl: item.replace(/\/+$/, ''), accessToken: '' }
      }
      const base = String(item?.baseUrl || item?.url || '').replace(/\/+$/, '')
      return {
        label: String(item?.label || item?.name || `QQ-${index + 1}`),
        baseUrl: base,
        accessToken: String(item?.accessToken || item?.token || ''),
        tokenFile: String(item?.tokenFile || ''),
      }
    })
    .filter((account) => account.baseUrl)
}

/** 收件人：接受数组或「a@x, b@y」这样的字符串，拆开去重只留像邮箱的 */
function normalizeMailTo(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;\s，；、]+/) : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const address = String(item || '').trim().toLowerCase()
    if (!address.includes('@')) continue
    if (seen.has(address)) continue
    seen.add(address)
    out.push(address)
  }
  return out
}

function clampInterval(value, fallback) {
  const number = Math.round(intOr(value, fallback))
  if (!Number.isFinite(number) || number < 1) return clampInterval(fallback, 15)
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(1, number))
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(expand(file), 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJsonPrivate(file, value) {
  const target = expand(file)
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temp, target)
  await chmod(target, 0o600)
  return target
}

/** 发信配置：patch 里的 mail 打底，旧私密文件、新设置文件依次覆盖 */
async function loadMailConfig(cfg) {
  const legacy = await readJson(cfg.mailFile, {})
  const stored = await readJson(cfg.settingsFile, {})
  const merged = {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    fromName: 'QQ 掉线监控',
    ...(cfg.mail || {}),
    ...(legacy && typeof legacy === 'object' ? legacy : {}),
    ...(stored?.mail && typeof stored.mail === 'object' ? stored.mail : {}),
  }
  merged.port = Number(merged.port) || 465
  merged.secure = merged.secure !== false
  if (!merged.from) merged.from = merged.user || ''
  return merged
}

/**
 * 拿 accessToken：配置里写了就用配置的；
 * 否则从 SnowLuma 的 onebot.json 里按端口找（这样 token 不用抄进 cordis.patch.yml，
 * 容器换了 token 监控也能自动跟上）。
 */
async function resolveAccessToken(account) {
  if (account.accessToken) return account.accessToken
  if (!account.tokenFile) return ''
  try {
    const raw = await readJson(account.tokenFile, {})
    const servers = raw?.networks?.httpServers || []
    let port = 0
    try {
      port = Number(new URL(account.baseUrl).port) || 80
    } catch {
      port = 0
    }
    const matched = servers.find((server) => Number(server?.port) === port) || servers[0]
    return String(matched?.accessToken || '')
  } catch {
    return ''
  }
}

async function oneBotCall(account, action, timeoutMs) {
  const headers = { 'Content-Type': 'application/json' }
  if (account.accessToken) headers.Authorization = `Bearer ${account.accessToken}`
  const response = await fetch(`${account.baseUrl}/${action}`, {
    method: 'POST',
    headers,
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  })
  const raw = await response.text()
  let body = null
  try {
    body = JSON.parse(raw)
  } catch {
    body = null
  }
  return { status: response.status, body, raw }
}

function describeBody(body) {
  if (!body || typeof body !== 'object') return ''
  const wording = body.wording || body.message || body.msg || ''
  return String(wording).trim()
}

/**
 * 探一次账号。返回 { online, reason, uin, nickname }
 * online=false 时 reason 写清楚是哪一种掉线（服务连不上 / 账号未登录 / token 不对）。
 */
async function probeAccount(rawAccount, cfg) {
  const account = { ...rawAccount, accessToken: await resolveAccessToken(rawAccount) }
  const timeoutMs = Math.max(3, intOr(cfg.timeoutSec, 10)) * 1000
  const attempts = Math.max(0, intOr(cfg.retry, 2)) + 1
  let lastError = null

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(Math.max(0, intOr(cfg.retryDelayMs, 8000)))
    try {
      const status = await oneBotCall(account, 'get_status', timeoutMs)
      if (status.status === 401 || status.status === 403) {
        return { online: false, reason: `OneBot 拒绝认证（HTTP ${status.status}），accessToken 可能不对` }
      }
      if (!status.body || typeof status.body !== 'object') {
        lastError = new Error(`OneBot 返回了非 JSON 内容（HTTP ${status.status}）：${status.raw.slice(0, 120)}`)
        continue
      }
      if (status.body.retcode !== undefined && status.body.retcode !== 0) {
        const detail = describeBody(status.body)
        return {
          online: false,
          reason: `OneBot 返回错误码 ${status.body.retcode}${detail ? `：${detail}` : ''}`,
        }
      }
      const data = status.body.data || {}
      if (data.online === false || data.good === false) {
        return { online: false, reason: `账号未登录（online=${data.online ?? '?'}，good=${data.good ?? '?'}）` }
      }
      // 有的实现不返回 online 字段，改用 get_login_info 兜底确认
      if (data.online === undefined && data.good === undefined) {
        const info = await oneBotCall(account, 'get_login_info', timeoutMs)
        const login = info.body?.data || {}
        if (info.body?.retcode === 0 && login.user_id) {
          return { online: true, uin: login.user_id, nickname: login.nickname || '' }
        }
        return { online: false, reason: `拿不到登录信息（HTTP ${info.status}）` }
      }
      // 在线时顺手把号码和昵称记下来，邮件里好认
      let uin
      let nickname
      try {
        const info = await oneBotCall(account, 'get_login_info', timeoutMs)
        if (info.body?.retcode === 0) {
          uin = info.body.data?.user_id
          nickname = info.body.data?.nickname
        }
      } catch {
        // 拿不到昵称不影响判断在线
      }
      return { online: true, uin, nickname }
    } catch (error) {
      lastError = error
    }
  }

  const reason = lastError?.message || String(lastError) || '未知错误'
  return { online: false, reason: `连不上 OneBot 服务（${account.baseUrl}）：${reason}` }
}

function displayName(item) {
  const record = item.record || {}
  const name = item.nickname || record.nickname || item.account.label
  const uin = item.uin || record.uin
  return uin ? `${name}（${uin}）` : name
}

function mailSubject(kind, items) {
  const first = items[0]
  if (items.length === 1) {
    if (kind === 'offline') return `【掉线提醒】QQ 账号离线：${displayName(first)}`
    return `【已恢复】QQ 账号重新在线：${displayName(first)}`
  }
  return kind === 'offline' ? `【掉线提醒】有 ${items.length} 个 QQ 账号离线` : `【已恢复】${items.length} 个 QQ 账号重新在线`
}

function mailBody({ kind, changed, all, checkedAt, intervalMinutes }) {
  const changedKeys = new Set(changed.map((item) => item.account.baseUrl))
  const rest = all.filter((item) => !changedKeys.has(item.account.baseUrl))
  const lines = [
    kind === 'offline' ? '有 QQ 账号掉线了。' : '掉线的 QQ 账号已经回来了。',
    '',
    `检测时间：${fmtTime(checkedAt)}（Asia/Shanghai）`,
    `主机：${hostname() || '本机'}`,
    '',
    changed.length === 1 ? '这个账号：' : '这些账号：',
  ]
  for (const item of changed) {
    lines.push(`  · ${displayName(item)} — ${item.state === 'online' ? '在线' : item.reason || '离线'}`)
    lines.push(`    OneBot：${item.account.baseUrl}`)
  }
  if (rest.length) {
    lines.push('', '其余账号：')
    for (const item of rest) {
      lines.push(
        `  · ${displayName(item)} — ${item.state === 'online' ? '在线' : `离线（${item.reason || '原因未知'}）`}`,
      )
    }
  }
  lines.push('', `检查频率：每 ${intervalMinutes} 分钟一次，只在状态变化时发信，不会反复轰炸。`)
  return lines.join('\n')
}

/** HTTP 小工具：JSON 响应、同源检查、读 JSON 请求体 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 同源检查：这个接口能改发信配置，别让别的站点替用户改。
 * 浏览器发 POST 一定带 Origin；Host 缺失（反向代理剥掉了）时放行。
 */
function sameOrigin(req) {
  const host = String(req.headers.host || '').trim().toLowerCase()
  const origin = String(req.headers.origin || '').trim().toLowerCase()
  if (!host) return true
  // 浏览器对同源请求通常不带 Origin 头，跨站请求一定会带，所以没有 Origin 就放行
  if (!origin) return true
  if (origin === 'null') return false
  try {
    return new URL(origin).host.toLowerCase() === host
  } catch {
    return false
  }
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体太大了')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const accounts = normalizeAccounts(cfg.accounts)
  const mailFile = cfg.mailFile
  const stateFile = cfg.stateFile
  const settingsFile = cfg.settingsFile

  // 运行时设置：网页里保存后立刻改这里，不用重启插件
  const settings = {
    mailTo: normalizeMailTo(cfg.mailTo),
    intervalMinutes: clampInterval(cfg.intervalMinutes, 15),
    mail: null,
  }
  let settingsLoaded = false
  let settingsLoading = null

  let state = { version: 1, accounts: {}, lastCheckAt: 0, lastMailAt: 0, lastMailError: '' }
  let stateLoaded = false
  let saveChain = Promise.resolve()
  let running = false

  // 定时器
  let timer = null
  let timerCancelled = false
  let nextTickAt = 0

  /** 设置文件里的值覆盖 patch 里的默认值 */
  async function ensureSettings() {
    if (settingsLoaded) return settings
    if (!settingsLoading) {
      settingsLoading = (async () => {
        const stored = await readJson(settingsFile, null)
        if (stored && typeof stored === 'object') {
          if (Array.isArray(stored.mailTo) || typeof stored.mailTo === 'string') {
            const list = normalizeMailTo(stored.mailTo)
            if (list.length) settings.mailTo = list
          }
          if (stored.intervalMinutes !== undefined) {
            settings.intervalMinutes = clampInterval(stored.intervalMinutes, settings.intervalMinutes)
          }
        }
        settingsLoaded = true
        return settings
      })().catch((error) => {
        settingsLoaded = true
        ctx.logger?.warn?.(`[qq-offline-alert] 设置文件读取失败：${error?.message || error}`)
        return settings
      })
    }
    return settingsLoading
  }

  /** 把当前设置写回 600 权限的设置文件 */
  async function persistSettings(mail) {
    const stored = await readJson(settingsFile, {})
    const previous = stored && typeof stored === 'object' ? stored : {}
    const next = {
      version: 1,
      ...previous,
      mailTo: settings.mailTo,
      intervalMinutes: settings.intervalMinutes,
    }
    if (mail) next.mail = mail
    return writeJsonPrivate(settingsFile, next)
  }

  async function ensureState() {
    if (stateLoaded) return state
    const loaded = await readJson(stateFile, null)
    if (loaded && typeof loaded === 'object') {
      state = {
        version: 1,
        accounts: loaded.accounts && typeof loaded.accounts === 'object' ? loaded.accounts : {},
        lastCheckAt: Number(loaded.lastCheckAt) || 0,
        lastMailAt: Number(loaded.lastMailAt) || 0,
        lastMailError: String(loaded.lastMailError || ''),
      }
    }
    stateLoaded = true
    return state
  }

  function persist() {
    const snapshot = JSON.parse(JSON.stringify(state))
    saveChain = saveChain
      .catch(() => {})
      .then(() => writeJsonPrivate(stateFile, snapshot))
      .catch((error) => {
        ctx.logger?.warn?.(`[qq-offline-alert] 状态写盘失败：${error?.message || error}`)
      })
    return saveChain
  }

  async function deliverMail(subject, text) {
    await ensureSettings()
    const mail = await loadMailConfig(cfg)
    if (!mail.user || !mail.password) {
      throw new Error('还没配发信邮箱，打开插件页填一下发信邮箱和授权码（或用 qq_alert_set_mail 设置）。')
    }
    const targets = settings.mailTo
    if (!targets.length) throw new Error('还没有收件邮箱，打开插件页填一个。')
    const sent = []
    for (const to of targets) {
      await sendMail({
        host: mail.host,
        port: mail.port,
        secure: mail.secure,
        user: mail.user,
        password: mail.password,
        from: mail.from,
        fromName: mail.fromName,
        to,
        subject,
        text,
        timeoutMs: Math.max(5, intOr(cfg.timeoutSec, 10)) * 1000,
      })
      sent.push(to)
    }
    return sent
  }

  /**
   * 跑一轮检查。notify=true 时按状态变化发信；
   * 上一轮邮件没发出去（notifyPending）的账号，这轮接着补发。
   */
  async function runCheck({ notify }) {
    if (running) return { skipped: '上一轮还没跑完' }
    running = true
    try {
      await ensureSettings()
      await ensureState()
      const checkedAt = Date.now()
      const results = await Promise.all(
        accounts.map(async (account) => {
          const key = account.baseUrl
          const previous = state.accounts[key] || {}
          const probe = await probeAccount(account, cfg)
          return {
            account,
            key,
            state: probe.online ? 'online' : 'offline',
            reason: probe.reason || '',
            uin: probe.uin || previous.uin,
            nickname: probe.nickname || previous.nickname,
            previous,
          }
        }),
      )

      const wentOffline = []
      const cameBack = []
      for (const item of results) {
        const before = item.previous.state
        const record = {
          state: item.state,
          uin: item.uin,
          nickname: item.nickname,
          reason: item.state === 'offline' ? item.reason : '',
          since: before === item.state ? item.previous.since || checkedAt : checkedAt,
          lastCheckAt: checkedAt,
          lastMailAt: item.previous.lastMailAt || 0,
          notifyPending: item.previous.notifyPending === true,
        }
        if (item.state === 'offline' && before !== 'offline') wentOffline.push(item)
        if (item.state === 'online' && before === 'offline') cameBack.push(item)
        // 恢复在线就清掉待补发的标记
        if (item.state === 'online') record.notifyPending = false
        state.accounts[item.key] = record
      }

      state.lastCheckAt = checkedAt

      // 上一轮没发出去的掉线提醒，这轮补上
      const pendingOffline = results.filter(
        (item) => item.state === 'offline' && state.accounts[item.key]?.notifyPending === true && !wentOffline.includes(item),
      )

      const notices = []
      if (notify && accounts.length) {
        const offlineItems = [...wentOffline, ...pendingOffline]
        const recoverItems = cfg.notifyOnRecover ? cameBack : []
        if (offlineItems.length) {
          try {
            const subject = mailSubject('offline', offlineItems)
            const text = mailBody({
              kind: 'offline',
              changed: offlineItems,
              all: results,
              checkedAt,
              intervalMinutes: settings.intervalMinutes,
            })
            const sent = await deliverMail(subject, text)
            const stamp = Date.now()
            state.lastMailAt = stamp
            state.lastMailError = ''
            for (const item of offlineItems) {
              state.accounts[item.key].notifyPending = false
              state.accounts[item.key].lastMailAt = stamp
            }
            notices.push({ kind: 'offline', sent, subject })
          } catch (error) {
            const message = error?.message || String(error)
            state.lastMailError = message
            for (const item of offlineItems) state.accounts[item.key].notifyPending = true
            notices.push({ kind: 'offline', error: message })
            ctx.logger?.warn?.(`[qq-offline-alert] 掉线提醒发信失败：${message}`)
          }
        }
        if (recoverItems.length) {
          try {
            const subject = mailSubject('recover', recoverItems)
            const text = mailBody({
              kind: 'recover',
              changed: recoverItems,
              all: results,
              checkedAt,
              intervalMinutes: settings.intervalMinutes,
            })
            const sent = await deliverMail(subject, text)
            state.lastMailAt = Date.now()
            state.lastMailError = ''
            notices.push({ kind: 'recover', sent, subject })
          } catch (error) {
            const message = error?.message || String(error)
            state.lastMailError = message
            notices.push({ kind: 'recover', error: message })
            ctx.logger?.warn?.(`[qq-offline-alert] 恢复提醒发信失败：${message}`)
          }
        }
      }

      await persist()
      return {
        at: checkedAt,
        results: results.map((item) => ({
          label: item.account.label,
          baseUrl: item.account.baseUrl,
          uin: state.accounts[item.key]?.uin,
          nickname: state.accounts[item.key]?.nickname,
          state: item.state,
          reason: item.reason,
        })),
        wentOffline: wentOffline.map((item) => item.account.label),
        cameBack: cameBack.map((item) => item.account.label),
        notices,
      }
    } finally {
      running = false
    }
  }

  function formatStatus() {
    const lines = []
    lines.push(`QQ 掉线监控：每 ${settings.intervalMinutes} 分钟检查一次，共 ${accounts.length} 个账号`)
    if (!accounts.length) lines.push('（配置里还没有账号，先去 cordis.patch.yml 的 accounts 里加）')
    for (const account of accounts) {
      const record = state.accounts[account.baseUrl] || {}
      const who = record.uin ? `${account.label}（${record.uin}）` : account.label
      const stateText = record.state === 'online' ? '在线' : record.state === 'offline' ? '离线' : '还没检查过'
      const reason = record.state === 'offline' && record.reason ? ` — ${record.reason}` : ''
      lines.push(`  · ${who}：${stateText}${reason}`)
      if (record.lastCheckAt) lines.push(`    最近检查 ${fmtTime(record.lastCheckAt)}，OneBot ${account.baseUrl}`)
    }
    lines.push('')
    lines.push(`上次整轮检查：${state.lastCheckAt ? fmtTime(state.lastCheckAt) : '还没跑过'}`)
    lines.push(
      `上次发信：${state.lastMailAt ? fmtTime(state.lastMailAt) : '还没发过'}${
        state.lastMailError ? `（上次失败：${state.lastMailError}）` : ''
      }`,
    )
    const recipients = settings.mailTo
    lines.push(`收件人：${recipients.length ? recipients.join('、') : '（还没填）'}`)
    return lines.join('\n')
  }

  // ── 定时器：按 settings.intervalMinutes 走，保存设置后重新排 ──
  function armTick(delayMs) {
    if (timerCancelled) return
    if (timer) clearTimeout(timer)
    nextTickAt = Date.now() + Math.max(1000, delayMs)
    timer = setTimeout(tick, Math.max(1000, delayMs))
  }

  async function tick() {
    if (timerCancelled) return
    try {
      const result = await runCheck({ notify: true })
      if (result?.notices?.length) {
        ctx.logger?.info?.(
          `[qq-offline-alert] ${result.notices
            .map((notice) => (notice.error ? `发信失败：${notice.error}` : `已发信：${notice.subject}`))
            .join('；')}`,
        )
      }
    } catch (error) {
      ctx.logger?.warn?.(`[qq-offline-alert] 检查出错：${error?.message || error}`)
    } finally {
      if (!timerCancelled) armTick(settings.intervalMinutes * 60 * 1000)
    }
  }

  // ── 网页接口 ──
  async function handleConfig(req, res) {
    if (!sameOrigin(req)) {
      return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' })
    }
    if (req.method === 'GET') {
      await ensureSettings()
      await ensureState()
      const mail = await loadMailConfig(cfg)
      return sendJson(res, 200, {
        ok: true,
        mail: {
          host: mail.host,
          port: mail.port,
          user: mail.user || '',
          hasPassword: Boolean(mail.password),
          fromName: mail.fromName || '',
        },
        mailTo: settings.mailTo,
        intervalMinutes: settings.intervalMinutes,
        monitoring: accounts.length > 0,
        accounts: accounts.map((account) => {
          const record = state.accounts[account.baseUrl] || {}
          return {
            label: account.label,
            baseUrl: account.baseUrl,
            uin: record.uin || null,
            nickname: record.nickname || '',
            state: record.state || 'unknown',
            reason: record.reason || '',
            lastCheckAt: record.lastCheckAt || 0,
          }
        }),
        lastCheckAt: state.lastCheckAt,
        lastMailAt: state.lastMailAt,
        lastMailError: state.lastMailError,
        nextCheckAt: nextTickAt,
        files: {
          settings: expand(settingsFile),
          state: expand(stateFile),
        },
      })
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST')
      return sendJson(res, 405, { ok: false, error: '只支持 GET / POST' })
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: `请求体解析失败：${error?.message || error}` })
    }

    await ensureSettings()
    const stored = await readJson(settingsFile, {})
    const previousMail = stored?.mail && typeof stored.mail === 'object' ? stored.mail : {}
    const legacyMail = await readJson(mailFile, {})
    const current = { ...(legacyMail && typeof legacyMail === 'object' ? legacyMail : {}), ...previousMail }

    const email = String(body.email ?? '').trim()
    const authCode = String(body.authCode ?? '').trim().replace(/\s+/g, '')
    const user = email || current.user || ''
    const password = authCode || current.password || ''

    if (!user.includes('@')) return sendJson(res, 400, { ok: false, error: '发信邮箱地址不对，检查一下' })
    if (!password) return sendJson(res, 400, { ok: false, error: '授权码是空的，QQ 邮箱要在「设置 → 账户」里生成 SMTP 授权码' })

    const mailTo = normalizeMailTo(body.mailTo !== undefined ? body.mailTo : settings.mailTo)
    if (!mailTo.length) return sendJson(res, 400, { ok: false, error: '至少填一个收件邮箱' })

    const intervalMinutes = clampInterval(
      body.intervalMinutes !== undefined ? body.intervalMinutes : settings.intervalMinutes,
      settings.intervalMinutes,
    )

    const host = String(body.host || current.host || 'smtp.qq.com').trim()
    const port = Number(body.port || current.port) || 465
    const secure = port === 465
    const mail = {
      host,
      port,
      secure,
      user,
      password,
      from: user,
      fromName: String(current.fromName || 'QQ 掉线监控'),
    }

    // 新填了授权码、或者换了发信邮箱，先连一次 SMTP 确认能登录
    let verified = ''
    if (authCode || email !== current.user) {
      try {
        verified = await verifySmtp({ host, port, secure, user, password, timeoutMs: 20000 })
      } catch (error) {
        return sendJson(res, 400, {
          ok: false,
          error: `这个邮箱 / 授权码没通过 SMTP 验证，没保存：${error?.message || error}`,
        })
      }
    }

    try {
      settings.mailTo = mailTo
      settings.intervalMinutes = intervalMinutes
      settings.mail = mail
      const file = await persistSettings(mail)
      if (accounts.length) armTick(intervalMinutes * 60 * 1000)
      ctx.logger?.info?.(
        `[qq-offline-alert] 设置已更新：每 ${intervalMinutes} 分钟检查，通知 ${mailTo.join('、')}，存到 ${file}`,
      )
      return sendJson(res, 200, {
        ok: true,
        verified,
        message: `已保存：每 ${intervalMinutes} 分钟检查一次，掉线时发到 ${mailTo.join('、')}${
          verified ? `（SMTP 登录方式 ${verified}）` : ''
        }`,
        mail: { host, port, user, hasPassword: Boolean(password), fromName: mail.fromName },
        mailTo,
        intervalMinutes,
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: `写设置文件失败：${error?.message || error}` })
    }
  }

  async function handleTestMail(req, res) {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' })
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
    await ensureSettings()
    try {
      const sent = await deliverMail(
        '【测试】QQ 掉线监控的邮件通道已连通',
        [
          '这是一封测试邮件。',
          '',
          `发送时间：${fmtTime(Date.now())}（Asia/Shanghai）`,
          `监控的账号：${accounts.map((account) => account.label).join('、') || '（还没配）'}`,
          `检查频率：每 ${settings.intervalMinutes} 分钟一次，掉线时通知。`,
        ].join('\n'),
      )
      return sendJson(res, 200, { ok: true, message: `测试邮件已发出：${sent.join('、')}` })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: `测试邮件没发出去：${error?.message || error}` })
    }
  }

  async function handleCheck(req, res) {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' })
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
    try {
      const result = await runCheck({ notify: true })
      if (result?.skipped) return sendJson(res, 200, { ok: false, error: `这轮先跳过：${result.skipped}` })
      return sendJson(res, 200, {
        ok: true,
        at: result.at,
        results: result.results,
        wentOffline: result.wentOffline,
        cameBack: result.cameBack,
        notices: result.notices,
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: `检查失败：${error?.message || error}` })
    }
  }

  // ── 工具 ──
  const statusTool = defineTool({
    name: 'qq_alert_status',
    description: '看 QQ 掉线监控的状态：每个账号现在在线还是离线、最近一次检查是什么时候、邮件通道配没配好。',
    parameters: {},
    output: textOut(),
    async execute() {
      await ensureSettings()
      await ensureState()
      return formatStatus()
    },
  })

  const checkTool = defineTool({
    name: 'qq_alert_check',
    description: '立刻检查一遍这台服务器上的 QQ 账号是否在线（不等定时器），返回每个账号的情况；真的掉线了也会发邮件。',
    parameters: {},
    output: textOut(),
    async execute() {
      const result = await runCheck({ notify: true })
      if (result?.skipped) return `这轮先跳过：${result.skipped}`
      const lines = [`检查时间：${fmtTime(result.at)}（Asia/Shanghai）`, '']
      for (const item of result.results) {
        const who = item.uin ? `${item.label}（${item.uin}）` : item.label
        lines.push(`· ${who}：${item.state === 'online' ? '在线' : `离线 — ${item.reason || '原因未知'}`}`)
      }
      if (result.wentOffline.length) lines.push('', `刚掉线：${result.wentOffline.join('、')}`)
      if (result.cameBack.length) lines.push('', `刚恢复：${result.cameBack.join('、')}`)
      for (const notice of result.notices) {
        lines.push(notice.error ? `发信失败：${notice.error}` : `已发邮件通知 ${notice.sent.join('、')}：${notice.subject}`)
      }
      return lines.join('\n')
    },
  })

  const setMailTool = defineTool({
    name: 'qq_alert_set_mail',
    description:
      '设置掉线提醒的发信邮箱（QQ 邮箱和授权码）、收件人和检查间隔。会先登录一次 SMTP 验证授权码，通过了才存到本机（权限 600）。网页的插件页里也能改。',
    parameters: {
      email: { type: 'string', description: '发信用的邮箱地址，例如 you@example.com（QQ 邮箱就填 xxx@qq.com）' },
      authCode: { type: 'string', description: '邮箱的 SMTP 授权码（不是登录密码；QQ 邮箱在设置 → 账户里生成）' },
      mailTo: { type: 'string', description: '可选，收件邮箱，多个用逗号隔开；不填保留原来的' },
      intervalMinutes: { type: 'number', description: '可选，检查间隔（分钟），默认 15' },
      host: { type: 'string', description: '可选，SMTP 服务器，默认 smtp.qq.com' },
      port: { type: 'number', description: '可选，默认 465' },
    },
    output: textOut(),
    async execute({ email, authCode, mailTo, intervalMinutes, host, port }) {
      await ensureSettings()
      const stored = await readJson(settingsFile, {})
      const previousMail = stored?.mail && typeof stored.mail === 'object' ? stored.mail : {}
      const emailText = String(email || previousMail.user || '').trim()
      const password = String(authCode || previousMail.password || '').trim()
      if (!emailText.includes('@')) return '邮箱地址看起来不对，没存。'
      if (!password) return '授权码是空的，没存。'
      const smtpHost = String(host || previousMail.host || 'smtp.qq.com').trim()
      const smtpPort = Number(port || previousMail.port) || 465
      const secure = smtpPort === 465
      try {
        const mechanism = await verifySmtp({ host: smtpHost, port: smtpPort, secure, user: emailText, password })
        const nextMailTo = mailTo !== undefined ? normalizeMailTo(mailTo) : settings.mailTo
        if (!nextMailTo.length) return '收件邮箱是空的，没存。'
        const nextInterval = clampInterval(
          intervalMinutes !== undefined ? intervalMinutes : settings.intervalMinutes,
          settings.intervalMinutes,
        )
        settings.mailTo = nextMailTo
        settings.intervalMinutes = nextInterval
        const file = await persistSettings({
          host: smtpHost,
          port: smtpPort,
          secure,
          user: emailText,
          password,
          from: emailText,
          fromName: String(previousMail.fromName || 'QQ 掉线监控'),
        })
        if (accounts.length) armTick(nextInterval * 60 * 1000)
        return `发信邮箱已验证（${smtpHost}:${smtpPort}，${mechanism}），设置存到 ${file}（权限 600）。\n提醒会发到：${nextMailTo.join('、')}，每 ${nextInterval} 分钟检查一次。`
      } catch (error) {
        return `这个邮箱没通过验证，没存：${error?.message || error}`
      }
    },
  })

  const testMailTool = defineTool({
    name: 'qq_alert_test_mail',
    description: '发一封测试邮件，确认掉线提醒的邮件通道真的通。',
    parameters: {},
    output: textOut(),
    async execute() {
      try {
        const sent = await deliverMail(
          '【测试】QQ 掉线监控的邮件通道已连通',
          [
            '这是一封测试邮件。',
            '',
            `发送时间：${fmtTime(Date.now())}（Asia/Shanghai）`,
            `监控的账号：${accounts.map((account) => account.label).join('、') || '（还没配）'}`,
            `检查频率：每 ${settings.intervalMinutes} 分钟一次，掉线时通知。`,
          ].join('\n'),
        )
        return `测试邮件已发出：${sent.join('、')}`
      } catch (error) {
        return `测试邮件没发出去：${error?.message || error}`
      }
    },
  })

  ctx.effect(() => ctx.tools.register(statusTool), 'dsh-qq-offline-alert.status()')
  ctx.effect(() => ctx.tools.register(checkTool), 'dsh-qq-offline-alert.check()')
  ctx.effect(() => ctx.tools.register(setMailTool), 'dsh-qq-offline-alert.setMail()')
  ctx.effect(() => ctx.tools.register(testMailTool), 'dsh-qq-offline-alert.testMail()')

  // 网页里改设置的三个小接口（同源，返回 JSON，不经过 DSH 的 /api 鉴权）
  ctx.inject(['webServer'], (hostCtx) => {
    const server = hostCtx.webServer
    const addRoute = (label, path, handler) => {
      hostCtx.effect(
        () => server.register({ kind: 'exact', path, handler }),
        `dsh-qq-offline-alert.route.${label}()`,
      )
    }
    addRoute('config', '/dsh-qq-offline-alert', handleConfig)
    addRoute('test', '/dsh-qq-offline-alert/test', handleTestMail)
    addRoute('check', '/dsh-qq-offline-alert/check', handleCheck)
  })

  // 启动后先等一会儿（别和系统启动抢资源），之后按设置里的间隔检查
  if (accounts.length) {
    ctx.effect(() => {
      timerCancelled = false
      void ensureSettings().then(() => {
        if (!timerCancelled) armTick(Math.max(5, intOr(cfg.firstCheckDelaySec, 60)) * 1000)
      })
      return () => {
        timerCancelled = true
        nextTickAt = 0
        if (timer) clearTimeout(timer)
        timer = null
      }
    }, 'dsh-qq-offline-alert.schedule()')
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'dsh-qq-offline-alert',
        order: 10350,
        text: () => {
          const recipients = settings.mailTo
          return [
            '## QQ 掉线监控（dsh-qq-offline-alert）',
            `- 每 ${settings.intervalMinutes} 分钟查一次配置里的 QQ 账号（OneBot HTTP 接口）是否在线；有人问「QQ 还挂着吗 / 掉线没」，用 \`qq_alert_status\` 看，想立刻确认用 \`qq_alert_check\`。`,
            recipients.length
              ? `- 真掉线了会自动发邮件到 ${recipients.join('、')}；发信邮箱或授权码要改，让用户在插件页里改（或 \`qq_alert_set_mail\`），改完可以用 \`qq_alert_test_mail\` 试一封。`
              : '- 还没配收件人：掉线只会记在状态里，不会发信。让用户打开这个插件的页面，填发信邮箱、授权码和收件人，保存就生效。',
          ].join('\n')
        },
      }),
    'dsh-qq-offline-alert.section()',
  )
}
