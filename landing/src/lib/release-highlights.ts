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
  version: "0.11.0",
  label: "safer backups and restores",
  items: [
    "Empty sources never replace good copies",
    "Retention counts only complete versions",
    "Failure alerts resent until they arrive",
    "Recovered instances start paused",
    "OpenAPI spec and wider MCP access",
  ],
  summary:
    "protection against empty sources, retention that counts only complete versions, failure alerts that are resent until they arrive, and recovered instances that start paused",
  post: "/blog/lazybackup-0-11-0-data-safety",
};

export const lazybroHighlights: ReleaseHighlights = {
  version: "0.11.0",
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
