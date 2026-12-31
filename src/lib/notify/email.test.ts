import { describe, expect, test } from 'bun:test'
import {
  buildNotificationEmail,
  resolveAllowedSmtpAddresses,
  sendEmailNotification,
  validateEmailConfigShape,
  type EmailChannelConfig,
} from './email'
import { buildBackupFailedPayload, withPayloadDefaults } from './failure-webhook'

const config: EmailChannelConfig = {
  host: 'smtp.example.com',
  port: 587,
  tls: 'starttls',
  user: 'mailer',
  password: 'super-secret-password',
  from: 'LazyBackup <backup@example.com>',
  to: ['ops@example.com', 'admin@example.com'],
}

describe('validateEmailConfigShape', () => {
  test('accepts a valid SMTP channel config and splits recipients', () => {
    const result = validateEmailConfigShape({
      host: 'smtp.example.com',
      port: 465,
      tls: 'implicit',
      user: 'u',
      password: 'p',
      from: 'backup@example.com',
      to: 'a@example.com\nb@example.com',
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.to).toEqual(['a@example.com', 'b@example.com'])
  })

  test('rejects bad host, port, tls, recipients and header injection', () => {
    expect(validateEmailConfigShape({ ...config, host: 'http://smtp' }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, port: 70000 }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, tls: 'ssl' as never }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, to: [] }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, from: 'a@example.com\r\nBcc: x@y.z' }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, to: ['ok@example.com', 'bad\n@example.com'] }).ok).toBe(false)
    expect(validateEmailConfigShape({ ...config, user: '', password: 'secret' }).ok).toBe(false)
  })

  test('follows ALLOW_LAN_WEBHOOKS for private SMTP hosts', () => {
    const previous = process.env.ALLOW_LAN_WEBHOOKS
    process.env.ALLOW_LAN_WEBHOOKS = 'false'
    try {
      expect(validateEmailConfigShape({ ...config, host: '192.168.1.9' }).ok).toBe(false)
      expect(validateEmailConfigShape({ ...config, host: 'localhost' }).ok).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.ALLOW_LAN_WEBHOOKS
      else process.env.ALLOW_LAN_WEBHOOKS = previous
    }
  })
})

describe('buildNotificationEmail', () => {
  test('escapes every value in HTML and builds a safe subject', () => {
    const payload = withPayloadDefaults(
      buildBackupFailedPayload({
        historyId: 'h1',
        configId: 'c1',
        backupName: '<script>alert("x")</script>',
        errorMessage: 'failed <img src=x onerror=1> & more',
        serverName: 'box & <b>',
        source: 'box: /srv/a<b>',
        destination: 'This host: /backups',
        url: 'https://lb.example.com/history/h1',
      })
    )
    const mail = buildNotificationEmail(payload, 'Home <1>')
    expect(mail.subject).toBe('[LazyBackup] Backup failed')
    expect(mail.subject).not.toContain('\n')
    expect(mail.html).not.toContain('<script>')
    expect(mail.html).not.toContain('<img')
    expect(mail.html).toContain('&lt;script&gt;')
    expect(mail.html).toContain('box &amp; &lt;b&gt;')
    expect(mail.html).toContain('https://lb.example.com/history/h1')
    expect(mail.text).toContain('Server: box & <b>')
    expect(mail.text).toContain('Open: https://lb.example.com/history/h1')
  })
})

describe('SMTP address policy', () => {
  test('allows private LAN when enabled, rejects link-local/metadata always', async () => {
    expect(
      (await resolveAllowedSmtpAddresses('192.168.1.9')).ok
    ).toBe(true)
    expect(
      (await resolveAllowedSmtpAddresses('169.254.169.254')).ok
    ).toBe(false)
    expect(
      (await resolveAllowedSmtpAddresses('metadata.google.internal')).ok
    ).toBe(false)
    expect(
      (
        await resolveAllowedSmtpAddresses('mail.lan', {
          lookup: async () => ['192.168.1.20'],
        })
      ).ok
    ).toBe(true)
    expect(
      (
        await resolveAllowedSmtpAddresses('mail.lan', {
          lookup: async () => ['192.168.1.20'],
          allowLan: false,
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await resolveAllowedSmtpAddresses('public.example', {
          lookup: async () => ['8.8.8.8'],
        })
      ).ok
    ).toBe(true)
  })
})

describe('sendEmailNotification', () => {
  test('builds transport options and scrubs the password from errors', async () => {
    let capturedOptions: Record<string, unknown> | undefined
    let capturedMessage: Record<string, unknown> | undefined
    const ok = await sendEmailNotification(
      config,
      withPayloadDefaults(buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' })),
      {
        lookup: async () => ['127.0.0.1'],
        transportFactory: (options) => {
          capturedOptions = options
          return {
            sendMail: async (message) => {
              capturedMessage = message
              return {}
            },
          }
        },
      }
    )
    expect(ok.ok).toBe(true)
    expect(capturedOptions).toMatchObject({
      host: '127.0.0.1',
      servername: 'smtp.example.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'mailer', pass: 'super-secret-password' },
    })
    expect(capturedOptions).not.toHaveProperty('lookup')
    expect(capturedMessage?.subject).toBe('[LazyBackup] Backup failed')
    expect(capturedMessage?.to).toBe('ops@example.com, admin@example.com')

    const failed = await sendEmailNotification(
      config,
      withPayloadDefaults(buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' })),
      {
        lookup: async () => ['127.0.0.1'],
        transportFactory: () => ({
          sendMail: async () => {
            const error = new Error(
              'Authentication failed for super-secret-password'
            ) as Error & { responseCode?: number; response?: string }
            error.responseCode = 535
            error.response = '5.7.8 Authentication failed for super-secret-password'
            throw error
          },
        }),
      }
    )
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('SMTP 535')
    expect(failed.error).toContain('Authentication failed')
    expect(failed.error).not.toContain('super-secret-password')
    expect(failed.error).toContain('***')
  })

  test('returns real DNS / timeout reasons without throwing', async () => {
    const dns = await sendEmailNotification(
      { ...config, host: 'missing.example' },
      withPayloadDefaults(buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' })),
      {
        lookup: async () => {
          throw new Error('ENOTFOUND')
        },
      }
    )
    expect(dns.ok).toBe(false)
    expect(dns.error).toContain('could not be resolved')

    const timeout = await sendEmailNotification(
      config,
      withPayloadDefaults(buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'x' })),
      {
        lookup: async () => ['127.0.0.1'],
        transportFactory: () => ({
          sendMail: async () => {
            const error = new Error('Connection timeout') as Error & { code?: string }
            error.code = 'ETIMEDOUT'
            throw error
          },
        }),
      }
    )
    expect(timeout.ok).toBe(false)
    expect(timeout.error).toContain('timed out')
  })
})
