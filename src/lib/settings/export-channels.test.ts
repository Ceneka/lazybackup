import { describe, expect, test } from 'bun:test'
import { buildConfigExport } from './export-config'

describe('config export notification channels', () => {
  test('never includes the email password and redacts webhook secrets', () => {
    const snapshot = buildConfigExport({
      servers: [],
      sshKeys: [],
      s3Profiles: [],
      backupConfigs: [],
      settings: [],
      notificationChannels: [
        {
          id: 'email1',
          name: 'Ops email',
          type: 'email',
          enabled: true,
          config: JSON.stringify({
            host: 'smtp.example.com',
            port: 587,
            tls: 'starttls',
            user: 'mailer',
            password: 'email-password-secret',
            from: 'backup@example.com',
            to: ['ops@example.com'],
          }),
          events: JSON.stringify(['backup.failed']),
        },
        {
          id: 'hook1',
          name: 'Extra hook',
          type: 'webhook',
          enabled: true,
          config: JSON.stringify({
            url: 'https://hooks.example.com/bot123/send?token=secret-token',
            method: 'POST',
            headersRaw: 'Authorization: Bearer header-secret\nContent-Type: application/json',
            bodyTemplate: '{"text":"{{errorMessage}} secret-body"}',
          }),
          events: JSON.stringify(['backup.failed']),
        },
      ],
    })
    const json = JSON.stringify(snapshot)
    expect(json).not.toContain('email-password-secret')
    expect(json).not.toContain('bot123')
    expect(json).not.toContain('secret-token')
    expect(json).not.toContain('header-secret')
    expect(json).not.toContain('secret-body')
    expect(snapshot.notificationChannels[0]?.config).toMatchObject({
      host: 'smtp.example.com',
      hasPassword: true,
    })
    expect(snapshot.notificationChannels[0]?.config).not.toHaveProperty('password')
    expect(snapshot.notificationChannels[1]?.config).toMatchObject({
      url: 'https://hooks.example.com',
      bodyTemplate: '***',
    })
  })
})
