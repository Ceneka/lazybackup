/**
 * Curated "what's new" copy for the landing badges and strips.
 *
 * Hand-edited on every release (see the `release` skill, step 4). Each
 * `version` must equal what is built: `lazybackup.version` the newest released
 * CHANGELOG.md section, `lazybro.version` bro/package.json. The two products
 * share a version today but may diverge. scripts/release-sync.test.ts fails
 * (and with it the pre-push hook) until both are refreshed, so the landing
 * never shows the previous release's news next to a newer download.
 *
 * Phrase items as what the current build has, not "new in X": when a release
 * has nothing new for one product, bump its version and keep the copy.
 */

export type ReleaseHighlights = {
  /** Version these highlights describe (pinned by scripts/release-sync.test.ts). */
  version: string;
  /** Short badge label, e.g. "one-click SSH keys". */
  label: string;
  /** Chips for the home "What's new" strip. */
  items: readonly string[];
  /** One clause for the /features intro: "Version X adds <summary>." */
  summary: string;
  /** Release blog post, or null to link the changelog entry instead. */
  post: string | null;
};

export const lazybackupHighlights: ReleaseHighlights = {
  version: "0.9.0",
  label: "deduplicated storage · live restores",
  items: [
    "Deduplicated storage",
    "Cancelable restores with live logs",
    "Overdue backup alerts",
    "Audit log viewer",
    "Storage for remote destinations",
  ],
  summary:
    "opt-in deduplicated storage that writes only new blocks (also to Bro Space), restores that run in the background with a live log and a Cancel button, alerts when a scheduled backup goes overdue, an audit log viewer, and storage totals for SSH, S3 and Bro destinations",
  post: null,
};

export const lazybroHighlights: ReleaseHighlights = {
  version: "0.9.0",
  label: "desktop app · back up your own folders",
  items: [
    "Desktop app with tray",
    "Back up your own folders",
    "Backup key wizard",
    "Self-updating",
  ],
  summary:
    "a desktop app for Windows, macOS and Linux that updates itself, and lets your friend back up their own folders to your LazyBackup",
  post: null,
};

/** Where "read more" points for a highlight: its post, else its changelog entry. */
export function highlightHref(h: ReleaseHighlights): string {
  return h.post ?? `/changelog#${h.version.replace(/[^0-9a-z]+/gi, "-")}`;
}
