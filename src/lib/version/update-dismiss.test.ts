import { describe, expect, test } from 'bun:test'
import { isUpdateNoticeDismissed } from './update-dismiss'

describe('isUpdateNoticeDismissed', () => {
  test('true only for the same version', () => {
    expect(isUpdateNoticeDismissed('0.8.1', '0.8.1')).toBe(true)
    expect(isUpdateNoticeDismissed('v0.8.1', '0.8.1')).toBe(true)
    expect(isUpdateNoticeDismissed('0.8.1', 'v0.8.1')).toBe(true)
    expect(isUpdateNoticeDismissed('0.8.0', '0.8.1')).toBe(false)
  })

  test('missing values are never dismissed', () => {
    expect(isUpdateNoticeDismissed(null, '0.8.1')).toBe(false)
    expect(isUpdateNoticeDismissed('', '0.8.1')).toBe(false)
    expect(isUpdateNoticeDismissed('0.8.1', null)).toBe(false)
    expect(isUpdateNoticeDismissed('0.8.1', '')).toBe(false)
    expect(isUpdateNoticeDismissed(undefined, undefined)).toBe(false)
  })
})
