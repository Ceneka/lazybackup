// Pure view-model: what the status payload means for the screens. Wording and
// classification match the previous page (bro/src/ui/index.html) on purpose.

import { formatBytes, plural, timeAgo, timeUntil } from './format';
import type {
  AutostartStatus,
  BroStatus,
  PublicConfig,
  StoredObject,
  SyncActivity,
  SyncStatus,
} from './types';

export const BACKUP_PREVIEW_COUNT = 8;

export function displayName(config: Pick<PublicConfig, 'remoteLabel'>): string {
  const label = (config.remoteLabel || '').trim();
  if (label && label !== 'LazyBro') return label;
  return 'your friend';
}

export function localName(config: Pick<PublicConfig, 'label'>): string {
  const label = (config.label || '').trim();
  if (label && label !== 'LazyBro') return label;
  return 'you';
}

export function isQuotaError(raw: string): boolean {
  return /quota/i.test(raw);
}

export function isDiskFullError(raw: string): boolean {
  return /enospc|no space left/i.test(raw);
}

export function humanizeSyncError(raw: string, name: string): string {
  if (isDiskFullError(raw)) {
    return `Needs attention: This disk is full. Free up space on it so ${name}'s backups can continue.`;
  }
  if (isQuotaError(raw)) {
    return `Needs attention: ${name}'s backups need more space than you agreed to lend. Ask ${name} to keep fewer backups, or agree on a bigger limit.`;
  }
  if (/object limit/i.test(raw)) {
    return `Needs attention: This folder has too many files. Ask ${name} to remove some old backups.`;
  }
  if (/exceeds maximum|too large|hard cap/i.test(raw)) {
    return `Needs attention: One backup is too big for this folder. Ask ${name} to split it into smaller backups.`;
  }
  if (/fetch failed|timed out|timeout|econn|enotfound|eai_again|network|socket|unreachable|offline/i.test(raw)) {
    return `Can't reach ${name}'s LazyBackup — we'll keep trying.`;
  }
  return "Needs attention: LazyBro couldn't finish the last check-in. It will try again.";
}

export type SyncIssue = {
  revoked: boolean;
  offline: boolean;
  /** Human text for a problem that needs a person; empty when there is none. */
  attention: string;
  raw: string;
};

export function classifySync(sync: Partial<SyncStatus>, name: string): SyncIssue {
  const raw = (sync.lastError || '').trim();
  const revoked =
    sync.authRevoked === true || /\((?:401|403)\)/.test(raw) || /HTTP (?:401|403)/.test(raw);
  const offline = !revoked && sync.hostReachable === false;
  let attention = '';
  if (!revoked && !offline && (sync.needsAttention === true || raw)) {
    attention = humanizeSyncError(raw, name);
  }
  return { revoked, offline, attention, raw };
}

export type UsageView = {
  over: boolean;
  percent: number;
  text: string;
};

export function usageView(sync: Partial<SyncStatus>, revoked: boolean, name: string): UsageView {
  const used = Number(sync.usedBytes) || 0;
  const quota = Number(sync.quotaBytes) || 0;
  const over = quota > 0 && used > quota;
  if (revoked) {
    return {
      over,
      percent: 0,
      text: `This connection is closed. Ask ${name} for a new invite to share again.`,
    };
  }
  if (quota > 0) {
    const free = Math.max(0, quota - used);
    const text = over
      ? `You're lending ${formatBytes(quota)}. ${formatBytes(used)} used — over the limit.`
      : `You're lending ${formatBytes(quota)}. ${formatBytes(used)} used — ${formatBytes(free)} free.`;
    return { over, percent: Math.min(100, Math.round((used / quota) * 100)), text };
  }
  return {
    over,
    percent: used > 0 ? 100 : 0,
    text: `You're lending this folder. ${formatBytes(used)} used.`,
  };
}

export type ConnectionView = {
  name: string;
  revoked: boolean;
  offline: boolean;
  attention: string;
  over: boolean;
  kicker: string;
  tone: 'ok' | 'warn' | 'error';
  heroTitle: string;
  usage: UsageView;
  /** Warning when the host disk holds less than the space we promised. */
  diskWarning: string;
  alert: { tone: 'warn' | 'error'; text: string } | null;
  lastCheckin: string;
};

export function connectionView(status: BroStatus): ConnectionView {
  const sync = status.sync ?? ({} as SyncStatus);
  const config = status.config;
  const name = displayName(config);
  const issue = classifySync(sync, name);
  const usage = usageView(sync, issue.revoked, name);
  const attention =
    issue.attention ||
    (usage.over
      ? `Needs attention: ${name}'s backups need more space than you agreed to lend. Ask ${name} to keep fewer backups, or agree on a bigger limit.`
      : '');

  const used = Number(sync.usedBytes) || 0;
  const quota = Number(sync.quotaBytes) || 0;
  const promisedFree = Math.max(0, quota - used);
  const diskFree = typeof status.diskFreeBytes === 'number' ? status.diskFreeBytes : null;
  const diskShort = !issue.revoked && quota > 0 && diskFree !== null && diskFree < promisedFree;
  const diskWarning = `Your disk has less free space than you promised to lend (${formatBytes(diskFree || 0)} free, ${formatBytes(promisedFree)} still promised).`;

  let alert: ConnectionView['alert'] = null;
  if (issue.revoked) {
    alert = {
      tone: 'error',
      text: "Your friend's LazyBackup doesn't recognise this connection. If they're rebuilding their server they may reconnect — your stored copies are kept until you disconnect.",
    };
  } else if (issue.offline) {
    alert = { tone: 'warn', text: `Can't reach ${name}'s LazyBackup — we'll keep trying.` };
  } else if (attention) {
    alert = { tone: 'warn', text: attention };
  } else if (diskShort) {
    alert = { tone: 'warn', text: diskWarning };
  }

  const kicker = issue.revoked
    ? 'Disconnected'
    : issue.offline
      ? 'Waiting to reconnect'
      : attention
        ? 'Needs attention'
        : 'Connected';

  return {
    name,
    revoked: issue.revoked,
    offline: issue.offline,
    attention,
    over: usage.over,
    kicker,
    tone: issue.revoked ? 'error' : issue.offline || attention ? 'warn' : 'ok',
    heroTitle: issue.revoked
      ? 'Connection removed'
      : issue.offline
        ? `Can't reach ${name} right now`
        : `Connected to ${name}`,
    usage,
    diskWarning,
    alert,
    lastCheckin: `Last check-in: ${timeAgo(sync.lastPingAt || sync.lastSyncAt)}`,
  };
}

export type ActivityView = {
  activity: string;
  hint: string;
  /** 0–100 while a download runs, otherwise null. */
  progress: number | null;
  /** Shown beside the activity line when a retry is pending. */
  retryAvailable: boolean;
};

export function activityView(status: BroStatus, view: ConnectionView, now = Date.now()): ActivityView {
  const sync = status.sync ?? ({} as SyncStatus);
  const act: Partial<SyncActivity> = sync.activity ?? {};
  const kind = act.kind || 'idle';
  const polls = Number(sync.pendingPulls) || 0;
  const recalls = Number(sync.pendingRecalls) || 0;
  const name = view.name;
  const interval = Math.max(5, Math.round((Number(status.config.pollIntervalMs) || 45000) / 1000));
  let activity = 'All caught up.';
  let hint = `LazyBro checks in every ${interval} seconds.`;
  let progress: number | null = null;

  if (view.revoked) {
    activity = 'Disconnected.';
    hint = `Ask ${name} for a new invite when you want to share again.`;
  } else if (view.offline) {
    activity = 'Waiting to reconnect.';
    // The last check-in is already on the header's own line: don't say it twice.
    hint = 'Backups already here are safe.';
  } else if (kind === 'downloading') {
    const total = Number(act.bytesTotal) || 0;
    const done = Math.min(total, Number(act.bytesDone) || 0);
    activity = `Downloading a backup from ${name}…`;
    hint =
      total > 0
        ? `${formatBytes(done)} of ${formatBytes(total)}. Keep LazyBro open until it finishes.`
        : 'Keep LazyBro open until it finishes.';
    if (total > 0) progress = Math.round((done / total) * 100);
  } else if (kind === 'uploading') {
    activity = `Sending a backup back to ${name}…`;
    hint = 'This can take a minute. Keep LazyBro open.';
  } else if (kind === 'deleting') {
    activity = 'Removing an old backup…';
    hint = 'Your friend removed it on their side, so LazyBro is clearing the copy here.';
  } else if (kind === 'verifying') {
    activity = 'Verifying stored backups…';
    hint = 'Checking the copies kept here to confirm they are intact. Keep LazyBro open.';
  } else if (kind === 'checking') {
    activity = `Checking in with ${name}…`;
    hint = 'This only takes a moment.';
  } else if (recalls > 0) {
    activity = `${name} is restoring a backup — keep LazyBro open.`;
    hint = 'This can take a minute.';
  } else if (polls > 0) {
    activity = `Receiving ${polls} ${plural(polls, 'backup…', 'backups…')}`;
    hint = 'Keep LazyBro open until it finishes.';
  } else if (view.attention && isDiskFullError(classifySync(sync, name).raw)) {
    activity = "You're not receiving new backups until this disk has space.";
    hint = 'Free up space on this disk. LazyBro will try again automatically.';
  } else if (view.over || (view.attention && isQuotaError(classifySync(sync, name).raw))) {
    activity = "You're not receiving new backups: the space you lend is used up.";
    hint = `Ask ${name} to keep fewer backups, or agree on a bigger limit.`;
  } else if (view.attention) {
    activity = view.attention;
    hint = 'LazyBro will try again automatically.';
  }

  const failures = Number(sync.consecutiveFailures) || 0;
  if (failures > 0 && !view.revoked && sync.nextAttemptAt) {
    hint += ` Next try ${timeUntil(sync.nextAttemptAt, now)}.`;
  }
  const raw = (sync.lastError || '').trim();
  return {
    activity,
    hint,
    progress,
    retryAvailable: !view.revoked && (failures > 0 || Boolean(raw)),
  };
}

export type BackupsView = {
  /** Newest first, every stored object. */
  sorted: StoredObject[];
  count: number;
  totalBytes: number;
};

export function backupsView(objects: StoredObject[] | undefined): BackupsView {
  const list = Array.isArray(objects) ? objects : [];
  let totalBytes = 0;
  for (const o of list) totalBytes += Number(o.size) || 0;
  const sorted = list.slice().sort((a, b) => {
    const diff = (Date.parse(b.mtime) || 0) - (Date.parse(a.mtime) || 0);
    if (diff !== 0) return diff;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return { sorted, count: list.length, totalBytes };
}

export function backupsSummary(view: BackupsView): string {
  if (view.count === 0) return '';
  return `${view.count} ${plural(view.count, 'backup', 'backups')} · ${formatBytes(view.totalBytes)}`;
}

export function autostartHint(autostart: AutostartStatus | undefined): string {
  if (!autostart?.supported) {
    return "Autostart isn't available here. Keep LazyBro open while your friend needs it.";
  }
  if (autostart.enabled) return 'LazyBro starts on its own when you log in.';
  return "Turn this on so your friend's backups keep working after a restart.";
}

export function folderLocked(status: Pick<BroStatus, 'objects'>): boolean {
  return Array.isArray(status.objects) && status.objects.length > 0;
}
