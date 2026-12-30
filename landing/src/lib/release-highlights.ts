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
  version: "0.12.0",
  label: "see your last 30 runs at a glance",
  items: [
    "Back up only the folders you choose",
    "Last 30 runs as coloured bars",
    "Group backups by source or destination",
    "Compact list view",
    "Warnings at the top of a run",
  ],
  summary:
    "backups of only the folders you choose, the last 30 runs of each backup at a glance, a backup list you can group, and clear notices for runs that finished with warnings",
  post: null,
};

export const lazybroHighlights: ReleaseHighlights = {
  version: "0.12.0",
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
