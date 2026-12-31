/**
 * Whether a browser hostname reaches only this machine. Used to warn during
 * first-run setup when the page was opened from another device.
 */
export function isLoopbackHostname(raw: string): boolean {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  if (host.startsWith('::ffff:')) {
    return isLoopbackHostname(host.slice('::ffff:'.length))
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  if (match[1] !== '127') return false
  return match.slice(1).every((part) => Number(part) <= 255)
}
