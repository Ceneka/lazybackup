import { describe, expect, test } from 'bun:test'
import {
  advisoriesAffecting,
  latestFixedVersion,
  parseAdvisoryFeed,
  worstAdvisorySeverity,
  type SecurityAdvisory,
} from './advisories'

function advisory(over: Partial<SecurityAdvisory> = {}): SecurityAdvisory {
  return {
    id: 'LB-2026-001',
    severity: 'high',
    summary: 'Restore path escapes the destination root',
    affected: '<0.8.1',
    fixed: '0.8.1',
    url: 'https://example.com/advisory',
    ...over,
  }
}

describe('parseAdvisoryFeed', () => {
  test('reads a valid feed', () => {
    const advisories = parseAdvisoryFeed({ advisories: [advisory()] })
    expect(advisories).toHaveLength(1)
    expect(advisories[0].id).toBe('LB-2026-001')
    expect(advisories[0].severity).toBe('high')
    expect(advisories[0].fixed).toBe('0.8.1')
  })

  test('strips a v prefix from fixed and accepts all severities', () => {
    for (const severity of ['low', 'medium', 'high', 'critical'] as const) {
      const [entry] = parseAdvisoryFeed({
        advisories: [advisory({ severity, fixed: 'v0.8.1' })],
      })
      expect(entry.severity).toBe(severity)
      expect(entry.fixed).toBe('0.8.1')
    }
  })

  test('drops malformed entries instead of the whole feed', () => {
    const advisories = parseAdvisoryFeed({
      advisories: [
        advisory(),
        null,
        'nope',
        { ...advisory(), id: '' },
        { ...advisory(), id: 'bad-severity', severity: 'apocalyptic' },
        { ...advisory(), id: 'bad-range', affected: '^0.8.0' },
        { ...advisory(), id: 'bad-fixed', fixed: 'soon' },
        { ...advisory(), id: 'no-summary', summary: '   ' },
      ],
    })
    expect(advisories.map((a) => a.id)).toEqual(['LB-2026-001'])
  })

  test('garbage payloads are empty and never throw', () => {
    for (const payload of [null, undefined, 'nope', 42, [], {}, { advisories: {} }]) {
      expect(() => parseAdvisoryFeed(payload)).not.toThrow()
      expect(parseAdvisoryFeed(payload)).toEqual([])
    }
  })

  test('non-http urls are kept as empty (advisory still shown)', () => {
    for (const url of ['javascript:alert(1)', 'ftp://x', '', 'not a url']) {
      const [entry] = parseAdvisoryFeed({
        advisories: [advisory({ url })],
      })
      expect(entry.url).toBe('')
    }
  })

  test('duplicate ids keep the first entry', () => {
    const advisories = parseAdvisoryFeed({
      advisories: [
        advisory({ summary: 'first' }),
        advisory({ summary: 'second' }),
      ],
    })
    expect(advisories).toHaveLength(1)
    expect(advisories[0].summary).toBe('first')
  })
})

describe('advisoriesAffecting', () => {
  const list = [
    advisory({ id: 'lt', affected: '<0.8.0' }),
    advisory({ id: 'lte', affected: '<=0.8.0' }),
    advisory({ id: 'range', affected: '>=0.7.0 <0.8.0' }),
    advisory({ id: 'fix-all', affected: '<0.9.0' }),
  ]

  test('filters by the running version', () => {
    expect(advisoriesAffecting(list, '0.7.5').map((a) => a.id)).toEqual([
      'lt',
      'lte',
      'range',
      'fix-all',
    ])
    expect(advisoriesAffecting(list, '0.8.0').map((a) => a.id)).toEqual([
      'lte',
      'fix-all',
    ])
    expect(advisoriesAffecting(list, '0.9.0')).toEqual([])
  })

  test('malformed current or range is not affected', () => {
    expect(advisoriesAffecting(list, 'lazybro')).toEqual([])
    expect(() => advisoriesAffecting(list, '')).not.toThrow()
  })
})

describe('latestFixedVersion / worstAdvisorySeverity', () => {
  test('picks the highest fixed version', () => {
    expect(
      latestFixedVersion([
        advisory({ fixed: '0.8.1' }),
        advisory({ id: 'b', fixed: '0.9.0' }),
      ])
    ).toBe('0.9.0')
    expect(latestFixedVersion([])).toBeNull()
  })

  test('picks the worst severity', () => {
    expect(
      worstAdvisorySeverity([
        advisory({ severity: 'low' }),
        advisory({ id: 'b', severity: 'critical' }),
        advisory({ id: 'c', severity: 'medium' }),
      ])
    ).toBe('critical')
    expect(worstAdvisorySeverity([])).toBeNull()
  })
})
