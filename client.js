// dsh-qq-offline-alert 的网页半侧：在插件详情页里渲染设置卡片。
//
// 宿主页面（插件页）负责标题、面包屑和「启用 / 卸载」，这里只画三块：
//   1. 通知设置：收件邮箱 + 检查间隔（这是插件唯一能配的业务设置）
//   2. 发信通道：只读显示插件从本机 msmtp 配置里扫到的发信信息
//   3. 运行状态：每个 QQ 账号当前在线 / 离线、上次检查和上次发信
// 保存走 /dsh-qq-offline-alert，由 Host 半侧写进 ~/.dsh/qq-offline-alert-settings.json。
window.__ModuleLoader__.load({
  id: 'dsh-qq-offline-alert',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const API = window.__DSH_QQ_ALERT_API__ || '/dsh-qq-offline-alert'

    // 和 DSH 的 API 一样挂在站点根路径下；按 baseURI 解析，子路径部署也不至于拼错
    function endpoint(path) {
      const relative = path.replace(/^\/+/, '')
      if (typeof document === 'undefined') return `/${relative}`
      try {
        return new URL(relative, document.baseURI).pathname
      } catch {
        return `/${relative}`
      }
    }

    async function call(path, init) {
      const response = await fetch(endpoint(path), {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        ...init,
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (!response.ok || (body && body.ok === false)) {
        throw new Error((body && body.error) || `请求失败（HTTP ${response.status}）`)
      }
      return body || {}
    }

    function timeText(timestamp) {
      if (!timestamp) return '—'
      try {
        return new Date(timestamp).toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour12: false,
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return String(timestamp)
      }
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 20px' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-module-platform)',
      },
      title: {
        margin: 0,
        fontSize: '14px',
        fontWeight: 500,
        lineHeight: '22px',
        color: 'var(--dsw-alias-label-primary)',
      },
      hint: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        boxSizing: 'border-box',
        width: '100%',
        height: '36px',
        padding: '0 10px',
        font: 'inherit',
        fontSize: '14px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)',
        outline: 'none',
      },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
      primary: {
        height: '34px',
        padding: '0 16px',
        font: 'inherit',
        fontSize: '13px',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary-inverted)',
        background: 'var(--dsw-alias-button-primary-fill)',
        border: 'none',
        borderRadius: 'var(--dsw-radius-sm)',
      },
      ghost: {
        height: '34px',
        padding: '0 14px',
        font: 'inherit',
        fontSize: '13px',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)',
      },
      status: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', lineHeight: '18px' },
      account: {
        display: 'flex',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '6px 0',
        borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
      },
      dot: (online) => ({
        display: 'inline-block',
        width: '7px',
        height: '7px',
        marginRight: '6px',
        borderRadius: '50%',
        background: online ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
      }),
      kv: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '13px', lineHeight: '20px' },
      key: { color: 'var(--dsw-alias-label-tertiary)' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
        wordBreak: 'break-all',
      },
      code: {
        margin: 0,
        padding: '10px 12px',
        overflowX: 'auto',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        whiteSpace: 'pre',
      },
      muted: { color: 'var(--dsw-alias-label-tertiary)' },
      warn: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-warning-primary, #c27b00)' },
      ok: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary)' },
      bad: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
    }

    const SAMPLE = (path) => `# ${path}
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

account default : qq`

    function Panel() {
      const [data, setData] = useState(null)
      const [form, setForm] = useState({
        mailTo: '',
        intervalMinutes: '15',
        mailUser: '',
        mailPassword: '',
        mailHost: '',
        mailPort: '',
      })
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [warning, setWarning] = useState('')

      const load = useCallback(async () => {
        try {
          const next = await call(API)
          setData(next)
          const channel = next.msmtp || {}
          setForm((prev) => ({
            mailTo: Array.isArray(next.mailTo) && next.mailTo.length ? next.mailTo.join(', ') : prev.mailTo,
            intervalMinutes: String(next.intervalMinutes || 15),
            mailUser: channel.user || '',
            mailPassword: '',
            mailHost: channel.host || 'smtp.qq.com',
            mailPort: String(channel.port || 587),
          }))
          setError('')
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const update = (key) => (event) => {
        const value = event && event.target ? event.target.value : ''
        setForm((prev) => ({ ...prev, [key]: value }))
      }

      async function save() {
        setBusy('save')
        setError('')
        setNotice('')
        setWarning('')
        try {
          const result = await call(API, {
            method: 'POST',
            body: JSON.stringify({
              mailTo: form.mailTo,
              intervalMinutes: Number(form.intervalMinutes) || 15,
              mailUser: form.mailUser,
              mailPassword: form.mailPassword,
              mailHost: form.mailHost,
              mailPort: form.mailPort,
            }),
          })
          setNotice(result.message || '已保存')
          setWarning(result.warning || '')
          await load()
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      async function clearMail() {
        setBusy('mail')
        setError('')
        setNotice('')
        setWarning('')
        try {
          const result = await call(API, {
            method: 'POST',
            body: JSON.stringify({
              mailTo: form.mailTo,
              intervalMinutes: Number(form.intervalMinutes) || 15,
              clearMail: true,
            }),
          })
          setNotice(result.message || '已清除发信账号')
          setWarning(result.warning || '')
          setForm((prev) => ({ ...prev, mailUser: '', mailPassword: '', mailHost: 'smtp.qq.com', mailPort: '587' }))
          await load()
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      async function sendTest() {
        setBusy('test')
        setError('')
        setNotice('')
        try {
          const result = await call('/dsh-qq-offline-alert/test', { method: 'POST', body: '{}' })
          setNotice(result.message || '测试邮件已发出')
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      async function checkNow() {
        setBusy('check')
        setError('')
        setNotice('')
        try {
          const result = await call('/dsh-qq-offline-alert/check', { method: 'POST', body: '{}' })
          const parts = []
          for (const item of result.results || []) {
            parts.push(`${item.label}：${item.state === 'online' ? '在线' : `离线（${item.reason || '原因未知'}）`}`)
          }
          if (result.wentOffline && result.wentOffline.length) parts.push(`刚掉线：${result.wentOffline.join('、')}`)
          if (result.cameBack && result.cameBack.length) parts.push(`刚恢复：${result.cameBack.join('、')}`)
          for (const item of result.notices || []) {
            parts.push(item.error ? `发信失败：${item.error}` : `已发邮件：${item.sent.join('、')}`)
          }
          setNotice(parts.join(' · ') || '检查完成')
          await load()
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      const msmtp = (data && data.msmtp) || {}
    const samplePath = msmtp.primaryPath || (msmtp.candidates && msmtp.candidates[0]) || '~/.msmtprc'
      const accounts = (data && data.accounts) || []
      const mailTo = (data && data.mailTo) || []

      return h(
        'div',
        { style: S.wrap },
        // ── 通知设置 ──
        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, '通知设置'),
          h(
            'p',
            { style: S.hint },
            '掉线时往下面的收件邮箱发一封信。发信账号可以在下面填，不填就自动读本机的 msmtp 配置。',
          ),
          h(
            'div',
            { style: S.field },
            h('span', { style: S.label }, '通知发到'),
            h('input', {
              style: S.input,
              type: 'text',
              placeholder: '收件邮箱，多个用逗号隔开',
              value: form.mailTo,
              onChange: update('mailTo'),
              autoComplete: 'off',
            }),
            h('span', { style: S.hint }, mailTo.length ? `当前：${mailTo.join('、')}` : '还没设收件人，掉线时不会发信。'),
          ),
          h(
            'div',
            { style: S.field },
            h('span', { style: S.label }, '检查间隔（分钟）'),
            h('input', {
              style: { ...S.input, maxWidth: '160px' },
              type: 'number',
              min: 1,
              max: 1440,
              step: 1,
              value: form.intervalMinutes,
              onChange: update('intervalMinutes'),
            }),
            h('span', { style: S.hint }, '默认 15 分钟一次，只在状态变化时发信，不会反复轰炸。'),
          ),
          h(
            'div',
            { style: S.field },
            h('span', { style: S.label }, '发信账号（填了就优先用它发信）'),
            h('input', {
              style: S.input,
              type: 'email',
              placeholder: '发信邮箱，例如 123456@qq.com',
              value: form.mailUser,
              onChange: update('mailUser'),
              autoComplete: 'off',
            }),
            h('input', {
              style: { ...S.input, marginTop: '6px' },
              type: 'password',
              placeholder: msmtp.configured ? '授权码已保存，留空表示不修改' : '授权码（不是 QQ 密码）',
              value: form.mailPassword,
              onChange: update('mailPassword'),
              autoComplete: 'new-password',
            }),
            h(
              'div',
              { style: { display: 'flex', gap: '6px', marginTop: '6px' } },
              h('input', {
                style: { ...S.input, flex: '1' },
                type: 'text',
                placeholder: 'smtp.qq.com',
                value: form.mailHost,
                onChange: update('mailHost'),
                autoComplete: 'off',
              }),
              h('input', {
                style: { ...S.input, width: '96px' },
                type: 'number',
                min: 1,
                max: 65535,
                placeholder: '587',
                value: form.mailPort,
                onChange: update('mailPort'),
              }),
            ),
            h(
              'span',
              { style: S.hint },
              msmtp.configured
                ? `已配置：${msmtp.user || ''}，改完点「保存」。`
                : '不填就自动读本机的 msmtp 配置（~/.msmtprc 等）；QQ 邮箱服务器是 smtp.qq.com:587。',
              msmtp.configured
                ? h(
                    'button',
                    { style: { ...S.ghost, marginLeft: '8px' }, type: 'button', disabled: busy !== '', onClick: clearMail },
                    busy === 'mail' ? '清除中…' : '清除',
                  )
                : null,
            ),
          ),
          h(
            'div',
            { style: S.row },
            h(
              'button',
              { style: S.primary, type: 'button', disabled: busy !== '', onClick: save },
              busy === 'save' ? '保存中…' : '保存',
            ),
            h(
              'button',
              { style: S.ghost, type: 'button', disabled: busy !== '', onClick: sendTest },
              busy === 'test' ? '发送中…' : '发测试邮件',
            ),
            h(
              'button',
              { style: S.ghost, type: 'button', disabled: busy !== '', onClick: checkNow },
              busy === 'check' ? '检查中…' : '立刻检查一次',
            ),
          ),
          error ? h('p', { style: S.bad }, error) : null,
          notice ? h('p', { style: S.ok }, notice) : null,
          warning ? h('p', { style: S.warn }, warning) : null,
          data && data.lastMailError ? h('p', { style: S.bad }, `上次发信失败：${data.lastMailError}`) : null,
        ),
        // ── 发信通道（只读，来自 msmtp） ──
        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, '发信通道'),
          msmtp.configured
            ? h(
                'div',
                { style: S.kv },
                h('span', null, h('span', { style: S.key }, '来源：'), '插件页配置（内置 SMTP 发送）'),
                h('span', null, h('span', { style: S.key }, '发信邮箱：'), msmtp.user || '—'),
                h(
                  'span',
                  null,
                  h('span', { style: S.key }, '服务器：'),
                  `${msmtp.host || 'smtp.qq.com'}:${msmtp.port || 587}（${msmtp.secure ? 'TLS' : 'STARTTLS'}）`,
                ),
              )
            : msmtp.found && !msmtp.error
            ? h(
                'div',
                { style: S.kv },
                h(
                  'span',
                  null,
                  h('span', { style: S.key }, '配置文件：'),
                  h('span', { style: S.mono }, msmtp.configPath),
                ),
                msmtp.account
                  ? h('span', null, h('span', { style: S.key }, '账号：'), msmtp.account)
                  : null,
                msmtp.from
                  ? h('span', null, h('span', { style: S.key }, '发信人：'), msmtp.from)
                  : null,
                msmtp.host
                  ? h(
                      'span',
                      null,
                      h('span', { style: S.key }, '服务器：'),
                      `${msmtp.host}:${msmtp.port}${msmtp.secure ? '（TLS）' : '（STARTTLS）'}`,
                    )
                  : null,
                h(
                  'span',
                  null,
                  h('span', { style: S.key }, '投递方式：'),
                  msmtp.binary ? 'msmtp 命令' : '内置 SMTP',
                ),
              )
            : h(
                'div',
                { style: S.kv },
                h(
                  'p',
                  { style: S.bad },
                  msmtp.error
                    ? msmtp.error
                    : `发信通道还没配置（不影响上面收件人和检查间隔的保存）。掉线时想收到邮件，就在这台机器上新建 ${samplePath}：`,
                ),
                h('pre', { style: S.code }, SAMPLE(samplePath)),
                h(
                  'p',
                  { style: S.hint },
                  `建好保存后回到这里点「发测试邮件」验证；不用重启插件，读的是文件本身。${
                    msmtp.primaryPath ? '注意文件名就是 .msmtprc（开头有个点），用记事本保存时别变成 .msmtprc.txt。' : ''
                  }`,
                ),
              ),
          msmtp.found && msmtp.error
            ? h('p', { style: S.bad }, msmtp.error)
            : null,
        ),
        // ── 运行状态 ──
        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, '运行状态'),
          h(
            'div',
            { style: S.status },
            h(
              'span',
              { style: S.muted },
              data
                ? `每 ${data.intervalMinutes} 分钟检查一次 · 上次检查 ${timeText(data.lastCheckAt)} · 下次 ${
                    data.nextCheckAt ? timeText(data.nextCheckAt) : '未排期'
                  }`
                : '读取中…',
            ),
          ),
          accounts.length
            ? accounts.map((account, index) =>
                h(
                  'div',
                  {
                    key: index,
                    style: {
                      ...S.account,
                      borderBottom: index === accounts.length - 1 ? 'none' : S.account.borderBottom,
                    },
                  },
                  h(
                    'span',
                    null,
                    h('span', { style: S.dot(account.state === 'online') }),
                    account.uin ? `${account.label}（${account.uin}）` : account.label,
                  ),
                  h(
                    'span',
                    { style: S.muted },
                    account.state === 'online'
                      ? '在线'
                      : account.state === 'offline'
                        ? `离线${account.reason ? `：${account.reason}` : ''}`
                        : '还没检查过',
                  ),
                ),
              )
            : h('span', { style: S.muted }, '这个插件还没配 QQ 账号（账号列表在 profile 配置里，网页不管它）。'),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-qq-offline-alert', order: 0 },
            (props) => {
              const view = props && props.view
              if (view === 'summary') return null
              return h(Panel)
            },
          ),
        )
      },
    }
  },
})
