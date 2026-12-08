// 一个够用的 SMTP 客户端：只发信、只验登录，不引第三方依赖。
//
// 支持两种连法：
//   - 465（secure: true）：一上来就 TLS，QQ / 163 / Gmail 都用这个
//   - 587（secure: false）：明文 EHLO 之后 STARTTLS，再认证
// 认证只做 AUTH LOGIN / AUTH PLAIN，够邮箱用。
import net from 'node:net'
import tls from 'node:tls'

const CRLF = '\r\n'
const DEFAULT_TIMEOUT = 20000

function b64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64')
}

function encodeHeader(value) {
  // 纯 ASCII 直接放，含中文就用 RFC 2047 的 Base64 编码字
  const text = String(value)
  if (/^[\x20-\x7e]*$/.test(text)) return text
  return `=?UTF-8?B?${b64(text)}?=`
}

function wrap76(text) {
  const chunks = String(text).match(/.{1,76}/g)
  return chunks ? chunks.join(CRLF) : ''
}

/** 邮件里的 Date 头：本地时区，形如 Tue, 08 Dec 2026 13:44:09 +0800 */
export function mailDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${days[date.getDay()]}, ${pad(date.getDate())} ${months[date.getMonth()]} ${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
}

/** 组装一封纯文本邮件（整个正文走 Base64，中文不会被截断） */
export function buildMessage({ from, fromName, to, subject, text, messageId }) {
  const headers = [
    `From: ${fromName ? `${encodeHeader(fromName)} ` : ''}<${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${mailDate()}`,
    `Message-ID: <${messageId || `${Date.now()}.${Math.random().toString(36).slice(2)}@dsh-qq-offline-alert`}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  return `${headers.join(CRLF)}${CRLF}${CRLF}${wrap76(Buffer.from(text, 'utf8').toString('base64'))}`
}

export class SmtpClient {
  constructor({ host, port = 465, secure = true, timeoutMs = DEFAULT_TIMEOUT }) {
    this.host = host
    this.port = Number(port) || 465
    this.secure = Boolean(secure)
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT
    this.socket = null
    this.buffer = ''
    this.queue = []
    this.waiters = []
    this.current = null
    this.closed = null
    this.listeners = null
  }

  async open() {
    this.socket = await this.#connect(this.secure)
    this.#attach(this.socket)
    const banner = await this.read()
    if (!/^220/.test(banner)) throw new Error(`SMTP 服务器没有正常应答：${banner}`)
    return banner
  }

  #connect(secure, existingSocket) {
    return new Promise((resolve, reject) => {
      let socket
      const onReady = () => {
        socket.setTimeout(0)
        socket.removeListener('error', onError)
        resolve(socket)
      }
      const onError = (err) => reject(err)
      if (existingSocket) {
        socket = tls.connect({ socket: existingSocket, servername: this.host }, onReady)
      } else if (secure) {
        socket = tls.connect({ host: this.host, port: this.port, servername: this.host }, onReady)
      } else {
        socket = net.connect({ host: this.host, port: this.port }, onReady)
      }
      socket.once('error', onError)
      socket.setTimeout(this.timeoutMs, () => {
        socket.destroy()
        reject(new Error(`连接 ${this.host}:${this.port} 超时`))
      })
    })
  }

  #attach(socket) {
    this.#detach()
    this.socket = socket
    socket.setEncoding('utf8')
    const onData = (chunk) => {
      this.buffer += chunk
      this.#pump()
    }
    const onError = (err) => this.#fail(err)
    const onClose = () => this.#fail(new Error('SMTP 连接被关闭'))
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    this.listeners = { onData, onError, onClose }
  }

  #detach() {
    if (!this.socket || !this.listeners) return
    this.socket.off('data', this.listeners.onData)
    this.socket.off('error', this.listeners.onError)
    this.socket.off('close', this.listeners.onClose)
    this.listeners = null
  }

  #pump() {
    for (;;) {
      const index = this.buffer.indexOf(CRLF)
      if (index < 0) return
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      if (/^\d{3}-/.test(line)) {
        if (!this.current) this.current = []
        this.current.push(line)
        continue
      }
      const block = [...(this.current || []), line].join(CRLF)
      this.current = null
      this.#deliver(block)
    }
  }

  #deliver(value) {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(value)
    else this.queue.push(value)
  }

  #fail(err) {
    if (this.closed) return
    this.closed = err
    for (const waiter of this.waiters.splice(0)) waiter.reject(err)
  }

  read(timeoutMs = this.timeoutMs) {
    if (this.queue.length) return Promise.resolve(this.queue.shift())
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      const waiter = {}
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error('等待 SMTP 服务器应答超时'))
      }, timeoutMs)
      waiter.resolve = (value) => {
        clearTimeout(timer)
        resolve(value)
      }
      waiter.reject = (err) => {
        clearTimeout(timer)
        reject(err)
      }
      this.waiters.push(waiter)
    })
  }

  async write(line) {
    if (!this.socket) throw new Error('SMTP 连接还没建立')
    await new Promise((resolve, reject) => {
      this.socket.write(`${line}${CRLF}`, (err) => (err ? reject(err) : resolve()))
    })
  }

  /** 发一条命令，检查返回码是不是期望值 */
  async cmd(line, expectCodes) {
    await this.write(line)
    const response = await this.read()
    const code = Number(response.slice(0, 3))
    if (expectCodes && !expectCodes.includes(code)) {
      throw new Error(`SMTP 命令 ${line.split(' ')[0]} 失败：${response}`)
    }
    return response
  }

  async ehlo() {
    const response = await this.cmd(`EHLO ${this.hostname || 'dsh.local'}`, [250])
    return response
  }

  async startTlsIfNeeded() {
    if (this.secure) return false
    const ehloText = await this.ehlo()
    if (!/^250[- ]STARTTLS/im.test(ehloText)) return false
    await this.cmd('STARTTLS', [220])
    const raw = this.socket
    this.#detach()
    this.socket = null
    this.buffer = ''
    this.closed = null
    const secured = await this.#connect(true, raw)
    this.secure = true
    this.#attach(secured)
    await this.ehlo()
    return true
  }

  async auth(username, password) {
    const ehloText = this.secure ? await this.ehlo() : ''
    const mechs = (ehloText.match(/^(?:250[- ])AUTH[ =](.+)$/im)?.[1] || '').toUpperCase()
    if (mechs.includes('LOGIN')) {
      await this.cmd('AUTH LOGIN', [334])
      await this.cmd(b64(username), [334])
      await this.cmd(b64(password), [235])
      return 'LOGIN'
    }
    if (mechs.includes('PLAIN') || !mechs) {
      await this.cmd(`AUTH PLAIN ${b64(`\u0000${username}\u0000${password}`)}`, [235])
      return 'PLAIN'
    }
    throw new Error(`服务器不支持 AUTH LOGIN/PLAIN（支持的：${mechs}）`)
  }

  async quit() {
    try {
      await this.cmd('QUIT', [221, 250])
    } catch {
      // 服务器已经关了也没关系
    }
    this.close()
  }

  close() {
    this.#detach()
    if (this.socket) {
      this.socket.end()
      this.socket.destroy()
      this.socket = null
    }
    this.closed = this.closed || new Error('SMTP 连接已关闭')
  }
}

/** 登录一下就走，只验证账号密码对不对 */
export async function verifySmtp({ host, port, secure, user, password, timeoutMs }) {
  const client = new SmtpClient({ host, port, secure, timeoutMs })
  client.hostname = 'dsh-qq-offline-alert'
  try {
    await client.open()
    await client.startTlsIfNeeded()
    const mechanism = await client.auth(user, password)
    await client.quit()
    return mechanism
  } catch (err) {
    client.close()
    throw err
  }
}

/** 真正发一封信 */
export async function sendMail({ host, port, secure, user, password, from, fromName, to, subject, text, timeoutMs }) {
  const client = new SmtpClient({ host, port, secure, timeoutMs })
  client.hostname = 'dsh-qq-offline-alert'
  try {
    await client.open()
    await client.startTlsIfNeeded()
    await client.auth(user, password)
    await client.cmd(`MAIL FROM:<${from}>`, [250])
    await client.cmd(`RCPT TO:<${to}>`, [250, 251])
    await client.cmd('DATA', [354])
    const message = buildMessage({ from, fromName, to, subject, text })
    await client.write(message)
    await client.write('.')
    const done = await client.read()
    const code = Number(done.slice(0, 3))
    if (code !== 250) throw new Error(`服务器拒收了这封信：${done}`)
    await client.quit()
    return done
  } catch (err) {
    client.close()
    throw err
  }
}
