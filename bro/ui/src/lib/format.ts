export function formatBytes(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let size = n;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i += 1;
  }
  const digits = i === 0 ? 0 : size < 10 ? 1 : 0;
  return `${size.toFixed(digits).replace(/\.0$/, '')} ${units[i]}`;
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'not yet';
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return 'not yet';
  const seconds = Math.max(0, Math.round((now - stamp) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function formatDate(iso: string): string {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return 'unknown date';
  return new Date(stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function timeUntil(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0) return 'soon';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes} min`;
  return `in about ${Math.round(minutes / 60)} h`;
}

export function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}
