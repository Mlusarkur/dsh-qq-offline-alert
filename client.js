// dsh-qq-offline-alert 的网页半侧：在插件详情页里渲染一张设置卡片。
//
// 宿主页面（插件页）负责标题、面包屑和「启用 / 卸载」，这里只画表单：
// 发信邮箱、SMTP 授权码、收件人、检查间隔。保存走 /dsh-qq-offline-alert，
// 由 Host 半侧校验 SMTP 后写进 ~/.dsh/qq-offline-alert-settings.json，保存即生效。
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
      muted: { color: 'var(--dsw-alias-label-tertiary)' },
      ok: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary)' },
      bad: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [form, setForm] = useState({ email: '', authCode: '', mailTo: '', intervalMinutes: '15' })
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')

      const load = useCallback(async () => {
        try {
          const next = await call(API)
          setData(next)
          setForm((prev) => ({
            email: next.mail && next.mail.user ? next.mail.user : prev.email,
            authCode: '',
            mailTo: Array.isArray(next.mailTo) && next.mailTo.length ? next.mailTo.join(', ') : prev.mailTo,
            intervalMinutes: String(next.intervalMinutes || 15),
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
        try {
          const result = await call(API, {
            method: 'POST',
            body: JSON.stringify({
              email: form.email,
              authCode: form.authCode,
              mailTo: form.mailTo,
              intervalMinutes: Number(form.intervalMinutes) || 15,
            }),
          })
          setNotice(result.message || '已保存')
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

      const mail = (data && data.mail) || {}
      const accounts = (data && data.accounts) || []
      const mailTo = (data && data.mailTo) || []

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.card },
          h('p', { style: S.title }, '邮件通知'),
          h(
            'p',
            { style: S.hint },
            '掉线时往下面的收件邮箱发一封信。填好点保存就生效，不用改任何配置文件。',
          ),
          h(
            'div',
            { style: S.field },
            h('span', { style: S.label }, '发信邮箱'),
            h('input', {
              style: S.input,
              type: 'email',
              placeholder: 'xxx@qq.com（用哪个 QQ 邮箱发信）',
              value: form.email,
              onChange: update('email'),
              autoComplete: 'off',
            }),
          ),
          h(
            'div',
            { style: S.field },
            h('span', { style: S.label }, 'SMTP 授权码'),
            h('input', {
              style: S.input,
              type: 'password',
              placeholder: mail.hasPassword ? '已设置，留空表示不修改' : 'QQ 邮箱 → 设置 → 账户 → 生成授权码',
              value: form.authCode,
              onChange: update('authCode'),
              autoComplete: 'new-password',
            }),
            h(
              'span',
              { style: S.hint },
              mail.hasPassword
                ? `当前用 ${mail.host || 'smtp.qq.com'}:${mail.port || 465}，授权码只保存在服务器本机（权限 600），不会回显。`
                : '还没填授权码，填完保存时会先验证一次能不能登录。',
            ),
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
            h(
              'span',
              { style: S.hint },
              mailTo.length ? `当前：${mailTo.join('、')}` : '还没设收件人，掉线时不会发信。',
            ),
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
          data && data.lastMailError ? h('p', { style: S.bad }, `上次发信失败：${data.lastMailError}`) : null,
        ),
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
                  { key: index, style: { ...S.account, borderBottom: index === accounts.length - 1 ? 'none' : S.account.borderBottom } },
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
