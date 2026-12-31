import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import nodemailer from 'nodemailer'
import {
  classifyIp,
  ipAllowed,
  normalizeHostname,
  validateHttpUrl,
  webhookUrlPolicy,
} from '@/lib/net/url-guard'
import { payloadToTags, type BackupFailedPayload } from '@/lib/notify/failure-webhook'

export type SmtpTlsMode = 'none' | 'starttls' | 'implicit'

export type EmailChannelConfig = {
  host: string
  port: number
  tls: SmtpTlsMode
  user?: string
  /** Stored in the channel config JSON; never returned, logged or exported. */
  password?: string
  from: string
  to: string[]
}

export type EmailConfigView = Omit<EmailChannelConfig, 'password'> & {
  hasPassword: boolean
}

export type SmtpIssue = { field: string; message: string }

const EMAIL_HEADER_FORBIDDEN_RE = /[\r\n\u0000]/
const EMAIL_ADDRESS_RE =
  /^(?:[^<>]*<)?[^<>\s@,;:]+@[^<>\s@,;:]+\.[^<>\s@,;:]+>?$|^(?:[^<>]*<)?[^<>\s@,;]+@localhost>?$/

export function isValidMailbox(raw: string): boolean {
  const value = raw.trim()
  if (!value || value.length > 320 || EMAIL_HEADER_FORBIDDEN_RE.test(value)) return false
  return EMAIL_ADDRESS_RE.test(value)
}

export function isValidSmtpHost(raw: string): boolean {
  const host = raw.trim()
  if (!host || host.length > 253) return false
  if (/[\s/\\@]/.test(host) || host.includes('://')) return false
  const unwrapped = normalizeHostname(host)
  if (classifyIp(unwrapped)) return true
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(host)
}

/** Structural + address checks shared by create/update validation (no DNS). */
export function validateEmailConfigShape(
  config: Partial<EmailChannelConfig> & { to?: unknown }
): { ok: true; value: EmailChannelConfig } | { ok: false; issues: SmtpIssue[] } {
  const issues: SmtpIssue[] = []
  const host = typeof config.host === 'string' ? config.host.trim() : ''
  if (!isValidSmtpHost(host)) {
    issues.push({ field: 'host', message: 'Enter an SMTP server name or IP address' })
  } else {
    const policy = {
      ...webhookUrlPolicy(),
      allowHttp: false as const,
      label: 'SMTP server',
    }
    const normalized = normalizeHostname(host)
    const literal = classifyIp(normalized)
    if (literal) {
      if (!ipAllowed(literal, policy)) {
        issues.push({ field: 'host', message: 'SMTP server targets a disallowed address' })
      }
    } else {
      const checked = validateHttpUrl(`https://${host}/`, policy)
      if (!checked.ok) {
        issues.push({ field: 'host', message: checked.error })
      }
    }
  }
  const port =
    typeof config.port === 'number'
      ? config.port
      : typeof (config.port as unknown) === 'string'
        ? Number(config.port)
        : NaN
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    issues.push({ field: 'port', message: 'Port must be a whole number from 1 to 65535' })
  }
  const tls = config.tls
  if (tls !== 'none' && tls !== 'starttls' && tls !== 'implicit') {
    issues.push({ field: 'tls', message: 'Choose none, STARTTLS or implicit TLS' })
  }
  const from = typeof config.from === 'string' ? config.from.trim() : ''
  if (!isValidMailbox(from)) {
    issues.push({ field: 'from', message: 'Enter a valid sender address' })
  }
  const rawToValue: unknown = config.to
  const rawTo = Array.isArray(rawToValue)
    ? rawToValue
    : typeof rawToValue === 'string'
      ? rawToValue.split(/[\n,]/)
      : []
  const to: string[] = []
  for (const entry of rawTo) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed) continue
    if (!isValidMailbox(trimmed)) {
      issues.push({ field: 'to', message: `Invalid recipient: ${trimmed}` })
      continue
    }
    if (!to.includes(trimmed)) to.push(trimmed)
  }
  if (to.length === 0) {
    issues.push({ field: 'to', message: 'Add at least one recipient' })
  }
  if (to.length > 20) {
    issues.push({ field: 'to', message: 'Use at most 20 recipients' })
  }
  const user = typeof config.user === 'string' ? config.user : undefined
  const password = typeof config.password === 'string' ? config.password : undefined
  if (user !== undefined && EMAIL_HEADER_FORBIDDEN_RE.test(user)) {
    issues.push({ field: 'user', message: 'User name contains an invalid character' })
  }
  if (password && !user?.trim()) {
    issues.push({ field: 'user', message: 'A user name is required when a password is set' })
  }
  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    value: {
      host,
      port,
      tls: tls as SmtpTlsMode,
      ...(user && user.trim() ? { user: user.trim() } : {}),
      ...(password ? { password } : {}),
      from,
      to,
    },
  }
}

export function redactEmailConfig(config: EmailChannelConfig): EmailConfigView {
  const { password, ...rest } = config
  return { ...rest, hasPassword: Boolean(password) }
}

/** HTML-escape every value that goes into the message body. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function htmlValue(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, '<br>')
}

export function buildNotificationEmail(
  payload: BackupFailedPayload,
  instanceName: string
): { subject: string; text: string; html: string } {
  const tags = payloadToTags(payload)
  // Title is one of our own fixed labels; still strip line breaks so a header
  // can never be injected through a future title.
  const title = tags.title.replace(/[\r\n]+/g, ' ').trim()
  const subject = `[LazyBackup] ${title}`
  const rows: Array<[string, string]> = [
    ['Instance', instanceName || tags.instanceName || 'LazyBackup'],
    ['Backup', payload.backupName ?? ''],
    ['Server', tags.serverName],
    ['Source', tags.source],
    ['Destination', tags.destination],
  ]
  if (payload.restoreTarget) rows.push(['Restore target', payload.restoreTarget])
  if (payload.errorMessage) rows.push(['Details', payload.errorMessage])
  if (payload.endedAt) rows.push(['Time', payload.endedAt])
  if (tags.url) rows.push(['Open', tags.url])
  const text = [
    title,
    '',
    ...rows.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`),
  ].join('\n')
  const htmlRows = rows
    .filter(([, value]) => value)
    .map(([label, value]) => {
      const rendered =
        label === 'Open'
          ? `<a href="${escapeHtml(value)}">${escapeHtml(value)}</a>`
          : htmlValue(value)
      return `<tr><th align="left" style="padding:4px 12px 4px 0;vertical-align:top">${escapeHtml(label)}</th><td style="padding:4px 0">${rendered}</td></tr>`
    })
    .join('')
  const html = `<h2>${escapeHtml(title)}</h2><table>${htmlRows}</table>`
  return { subject, text, html }
}

export type MailTransport = {
  sendMail(message: {
    from: string
    to: string
    subject: string
    text: string
    html: string
  }): Promise<unknown>
}

export type EmailSendOptions = {
  lookup?: (hostname: string) => Promise<string[]>
  transportFactory?: (options: Record<string, unknown>) => MailTransport
  timeoutMs?: number
  instanceName?: string
}

export type SendResult = { ok: boolean; error?: string }

function defaultLookup(hostname: string): Promise<string[]> {
  return dnsLookup(normalizeHostname(hostname), { all: true, verbatim: true }).then(
    (rows) => rows.map((row) => row.address)
  )
}

/** Same private-address policy as webhooks (ALLOW_LAN_WEBHOOKS controls LAN). */
export async function resolveAllowedSmtpAddresses(
  host: string,
  options: { lookup?: (hostname: string) => Promise<string[]>; allowLan?: boolean } = {}
): Promise<{ ok: true; addresses: string[] } | { ok: false; error: string }> {
  const base = webhookUrlPolicy(
    options.allowLan === undefined ? undefined : { allowLan: options.allowLan }
  )
  const policy = { ...base, allowHttp: false as const, label: 'SMTP server' }
  const normalized = normalizeHostname(host)
  const literal = classifyIp(normalized)
  if (literal) {
    if (!ipAllowed(literal, policy)) {
      return { ok: false, error: 'SMTP server targets a disallowed address' }
    }
    return { ok: true, addresses: [normalized] }
  }
  const shape = validateHttpUrl(`https://${host}/`, policy)
  if (!shape.ok) return shape
  const lookup = options.lookup ?? defaultLookup
  let addresses: string[]
  try {
    addresses = [...new Set(await lookup(normalized))]
  } catch {
    return { ok: false, error: `SMTP server ${host} could not be resolved` }
  }
  if (addresses.length === 0) {
    return { ok: false, error: `SMTP server ${host} could not be resolved` }
  }
  for (const address of addresses) {
    const ipClass = classifyIp(address)
    if (!ipClass || !ipAllowed(ipClass, policy)) {
      return { ok: false, error: 'SMTP server targets a disallowed address' }
    }
  }
  return { ok: true, addresses }
}

function scrubEmailError(message: string, config: EmailChannelConfig): string {
  let out = message
  for (const secret of [config.password, config.user].filter(Boolean) as string[]) {
    if (secret.length >= 3) out = out.split(secret).join('***')
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, 500) || 'SMTP request failed'
}

function describeMailError(error: unknown, config: EmailChannelConfig): string {
  if (!(error instanceof Error)) return scrubEmailError('SMTP request failed', config)
  const record = error as Error & {
    code?: unknown
    responseCode?: unknown
    response?: unknown
  }
  const responseCode =
    typeof record.responseCode === 'number' ? record.responseCode : null
  const response =
    typeof record.response === 'string' && record.response.trim()
      ? record.response.trim()
      : null
  let message: string
  if (response) {
    message = responseCode ? `SMTP ${responseCode}: ${response}` : `SMTP: ${response}`
  } else if (record.code === 'ETIMEDOUT' || error.name === 'AbortError') {
    message = 'SMTP connection timed out'
  } else if (record.code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(String(record.code ?? ''))) {
    message = 'SMTP server could not be resolved'
  } else if (record.code === 'ECONNECTION' || record.code === 'ESOCKET') {
    message = `SMTP connection failed: ${error.message}`
  } else {
    message = error.message || 'SMTP request failed'
  }
  return scrubEmailError(message, config)
}

/**
 * Send one event email over SMTP. Never throws; the password is scrubbed from
 * every error message.
 */
export async function sendEmailNotification(
  config: EmailChannelConfig,
  payload: BackupFailedPayload,
  options: EmailSendOptions & { instanceName?: string } = {}
): Promise<SendResult> {
  const resolved = await resolveAllowedSmtpAddresses(config.host, {
    lookup: options.lookup,
  })
  if (!resolved.ok) return { ok: false, error: resolved.error }

  const timeoutMs = options.timeoutMs ?? 10_000
  const mail = buildNotificationEmail(payload, options.instanceName ?? '')
  // Connect to the already-checked address; nodemailer 11 resolves names on
  // its own (ignores `lookup`), so keeping the hostname here would let a
  // second DNS answer bypass the private-address check. The hostname stays as
  // SNI/servername for certificate verification.
  const normalizedHost = normalizeHostname(config.host)
  const pinnedAddress =
    resolved.addresses.find((address) => isIP(address) === 4) ??
    resolved.addresses[0]!
  const transportOptions: Record<string, unknown> = {
    host: pinnedAddress,
    ...(isIP(normalizedHost) ? {} : { servername: normalizedHost }),
    port: config.port,
    secure: config.tls === 'implicit',
    requireTLS: config.tls === 'starttls',
    ignoreTLS: config.tls === 'none',
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    ...(config.user
      ? { auth: { user: config.user, pass: config.password ?? '' } }
      : {}),
  }
  try {
    const transport = options.transportFactory
      ? options.transportFactory(transportOptions)
      : (nodemailer.createTransport(transportOptions as never) as unknown as MailTransport)
    await transport.sendMail({
      from: config.from,
      to: config.to.join(', '),
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describeMailError(error, config) }
  }
}
