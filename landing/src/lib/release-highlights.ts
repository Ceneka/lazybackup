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
  version: "0.8.0",
  label: "3-2-1 copies · verified archives",
  items: [
    "Linked copies (3-2-1)",
    "Verified archives",
    "Daily/weekly/monthly retention",
    "Cancel runs and time limits",
    "Prometheus metrics",
    "Update notice",
  ],
  summary:
    "linked copies for 3-2-1 backups, archives that verify themselves before and after landing, daily/weekly/monthly retention with a preview, cancellable runs with time limits, a scheduled-run queue with automatic retries, post-backup and on-failure commands, and Prometheus metrics",
  post: null,
};

export const lazybroHighlights: ReleaseHighlights = {
  version: "0.8.0",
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
