/**
 * Canonical screenshot list for the landing page.
 *
 * Paths support `{servers.production}`, `{backups.postgres}` and
 * `{history.nginx-failed}` placeholders, filled from the `POST /api/seed`
 * response so this file never needs real database IDs.
 *
 * Run with: see landing/README.md → "Screenshots".
 */

export type ScreenshotTheme = "light" | "dark"

export type ScreenshotViewport = {
  width: number
  height: number
}

export type ScreenshotAction =
  | { type: "click"; text?: string; selector?: string }
  | { type: "fill"; selector: string; value: string }
  | { type: "select"; selector: string; value: string }
  | {
      type: "scrollTo"
      selector?: string
      text?: string
      block?: "start" | "center" | "end" | "nearest"
    }
  | { type: "waitForText"; text: string; timeoutMs?: number }
  | { type: "waitForSelector"; selector: string; timeoutMs?: number }
  | { type: "scrollToY"; y: number }
  | { type: "scrollBy"; y: number }
  | { type: "replaceOrigin"; value: string }
  | { type: "wait"; ms: number }

export type ScreenshotSpec = {
  /** File name under landing/public/screenshots. */
  file: string
  /** App path, with optional seed-id placeholders. */
  path: string
  /** Defaults to light. */
  theme?: ScreenshotTheme
  /** Defaults to 1440×900. */
  viewport?: ScreenshotViewport
  /**
   * Phone emulation: touch + mobile UA, rendered at 3× so the PNG stays sharp
   * inside a device frame. Defaults the viewport to 390×844 (iPhone 15).
   */
  mobile?: boolean
  /** Visible text that proves the page (not a spinner) is ready. */
  waitFor?: string
  /** CSS selector to wait for instead of / in addition to text. */
  waitForSelector?: string
  /** Keep a toast on screen (e.g. the database test result). */
  allowToast?: boolean
  actions?: ScreenshotAction[]
}

const DESKTOP: ScreenshotViewport = { width: 1440, height: 900 }
const FORM: ScreenshotViewport = { width: 984, height: 974 }

export const SCREENSHOTS: ScreenshotSpec[] = [
  {
    file: "dashboard.png",
    path: "/",
    waitFor: "Backup status",
    waitForSelector: '[aria-label="Daily backup runs"]',
  },
  {
    file: "dashboard-dark.png",
    path: "/",
    theme: "dark",
    waitFor: "Backup status",
    waitForSelector: '[aria-label="Daily backup runs"]',
  },
  {
    file: "status.png",
    path: "/status",
    waitFor: "Checklist",
  },
  {
    file: "backups.png",
    path: "/backups",
    waitFor: "Backup Configurations",
    actions: [{ type: "waitForText", text: "WordPress site" }],
  },
  {
    file: "backup-detail.png",
    path: "/backups/{backups.wordpress}",
    waitFor: "Running since",
  },
  {
    file: "backup-form.png",
    path: "/backups/new?recipe=server-path-local",
    waitFor: "Transfer",
    actions: [
      { type: "fill", selector: "#name", value: "WordPress site" },
      {
        type: "select",
        selector: "#from-server-select",
        value: "{servers.production}",
      },
      { type: "fill", selector: "#from-path", value: "/var/www/html" },
      { type: "click", selector: "#to-s3" },
      {
        type: "waitForSelector",
        selector: '#to-s3-select option[value]:not([value=""])',
        timeoutMs: 10_000,
      },
      { type: "select", selector: "#to-s3-select", value: "{s3.minio}" },
      { type: "fill", selector: "#to-path", value: "prod/wordpress/" },
      { type: "waitForText", text: "Daily at 02:00" },
    ],
  },
  {
    file: "db-dump-form.png",
    path: "/backups/{backups.postgres}/edit",
    viewport: FORM,
    waitFor: "Database connection",
    actions: [
      { type: "scrollTo", text: "Database connection", block: "start" },
      { type: "scrollBy", y: -60 },
    ],
  },
  {
    file: "db-connection.png",
    path: "/backups/{backups.postgres}/edit",
    viewport: FORM,
    waitFor: "Database connection",
    allowToast: true,
    actions: [
      { type: "scrollTo", text: "Database connection", block: "start" },
      { type: "scrollBy", y: -60 },
      { type: "click", text: "Test connection" },
      { type: "waitForText", text: "Database connection OK", timeoutMs: 8000 },
    ],
  },
  {
    file: "history.png",
    path: "/history",
    waitFor: "Backup History",
    actions: [{ type: "waitForSelector", selector: "table tbody tr", timeoutMs: 30_000 }],
  },
  {
    file: "history-detail.png",
    path: "/history/{history.nginx-failed}",
    waitFor: "Backup failed",
  },
  {
    file: "restore-dialog.png",
    path: "/history/{history.wordpress-success}",
    waitFor: "Backup Details",
    actions: [
      { type: "click", text: "Restore path" },
      { type: "waitForText", text: "Restore path tree?" },
    ],
  },
  {
    file: "browse-files.png",
    path: "/history/{history.wordpress-success}",
    waitFor: "Backup Details",
    actions: [
      { type: "click", text: "Browse files" },
      { type: "waitForText", text: "Browse backup files" },
      { type: "click", text: "wp-content/" },
      { type: "waitForText", text: "uploads/" },
      { type: "click", text: "uploads/" },
      { type: "waitForText", text: "2026/" },
      { type: "click", text: "2026/" },
      { type: "waitForText", text: "12/" },
      { type: "click", text: "12/" },
      { type: "waitForText", text: "product-launch.jpg" },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/product-launch.jpg"]',
      },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/newsletter-december.pdf"]',
      },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/team-retreat.jpg"]',
      },
      { type: "wait", ms: 200 },
    ],
  },
  {
    file: "restore-test.png",
    path: "/backups/{backups.postgres}",
    waitFor: "PostgreSQL · app DB",
    actions: [
      { type: "click", text: "Restore test" },
      { type: "waitForText", text: "Restore test passed" },
      { type: "waitForText", text: "triggered by Schedule" },
      { type: "wait", ms: 250 },
    ],
  },
  {
    file: "dedup-verify.png",
    path: "/backups/{backups.git}",
    waitFor: "Static site (Git mirror)",
    actions: [
      { type: "click", text: "Verify" },
      { type: "waitForText", text: "Storage looks healthy" },
      { type: "waitForText", text: "Deep check" },
      { type: "wait", ms: 250 },
    ],
  },
  {
    file: "connections.png",
    path: "/connections?tab=servers",
    waitFor: "Bootstrap key (ed25519)",
  },
  {
    file: "servers.png",
    path: "/servers/{servers.production}/test",
    waitFor: "Connection OK",
  },
  {
    file: "s3-profiles.png",
    path: "/connections?tab=s3",
    waitFor: "MinIO · homelab",
  },
  {
    file: "settings.png",
    path: "/settings?tab=general",
    waitFor: "Time & schedule",
  },
  {
    file: "encryption.png",
    path: "/settings?tab=encryption",
    waitFor: "Primary 2026",
    actions: [
      { type: "scrollTo", text: "Create new key", block: "start" },
      { type: "scrollBy", y: -140 },
    ],
  },
  {
    file: "mcp-api.png",
    path: "/settings?tab=mcp",
    waitFor: "Claude Desktop",
    actions: [
      { type: "scrollToY", y: 0 },
      { type: "replaceOrigin", value: "https://lazybackup.example.com" },
    ],
  },
  {
    file: "bro-space.png",
    path: "/settings?tab=bro",
    waitFor: "Basement NAS · bro",
    actions: [
      { type: "scrollToY", y: 250 },
    ],
  },
  {
    file: "bro-invite-wizard.png",
    path: "/settings?tab=bro",
    waitFor: "Invite friend",
    actions: [
      { type: "click", text: "Invite friend" },
      { type: "waitForText", text: "Where can your friend find you?" },
      { type: "click", text: "Continue" },
      { type: "waitForText", text: "Who are you inviting?" },
      { type: "waitForText", text: "Suggested:" },
    ],
  },
  {
    file: "bro-recovery-kit.png",
    path: "/settings?tab=bro",
    waitFor: "Basement NAS · bro",
    actions: [
      { type: "click", text: "Recovery kit" },
      { type: "waitForText", text: "Recovery kit for Basement NAS" },
    ],
  },
  {
    file: "bro-retention.png",
    path: "/backups/{backups.brodocs}/edit",
    viewport: { width: 984, height: 1920 },
    waitFor: "Keep restore points for",
    actions: [
      { type: "scrollTo", text: "Keep restore points for", block: "center" },
    ],
  },
  {
    file: "history-incremental.png",
    path: "/history/{history.blog-incremental}",
    waitFor: "Backup Details",
    actions: [
      { type: "click", text: "Command Output" },
      { type: "waitForText", text: "Incremental: unchanged files hard-linked" },
      { type: "scrollTo", text: "Incremental: unchanged files hard-linked", block: "center" },
    ],
  },
  // Phone shots (390×844 @3x) for device mockups on the landing.
  {
    file: "mobile-dashboard.png",
    path: "/",
    mobile: true,
    waitFor: "Backup status",
    waitForSelector: '[aria-label="Daily backup runs"]',
  },
  {
    file: "mobile-dashboard-dark.png",
    path: "/",
    mobile: true,
    theme: "dark",
    waitFor: "Backup status",
    waitForSelector: '[aria-label="Daily backup runs"]',
  },
  {
    file: "mobile-backups.png",
    path: "/backups",
    mobile: true,
    waitFor: "Backup Configurations",
    actions: [{ type: "waitForText", text: "WordPress site" }],
  },
  {
    file: "mobile-backup-detail.png",
    path: "/backups/{backups.wordpress}",
    mobile: true,
    waitFor: "Running since",
  },
  {
    file: "mobile-history.png",
    path: "/history",
    mobile: true,
    waitFor: "Backup History",
    actions: [{ type: "waitForText", text: "Nginx configs", timeoutMs: 30_000 }],
  },
  {
    file: "mobile-history-detail.png",
    path: "/history/{history.nginx-failed}",
    mobile: true,
    theme: "dark",
    waitFor: "Backup failed",
  },
  {
    file: "mobile-status.png",
    path: "/status",
    mobile: true,
    waitFor: "Checklist",
  },
  {
    file: "mobile-restore-dialog.png",
    path: "/history/{history.wordpress-success}",
    mobile: true,
    waitFor: "Backup Details",
    actions: [
      { type: "click", text: "Restore path" },
      { type: "waitForText", text: "Restore path tree?" },
    ],
  },
  {
    file: "mobile-browse-files.png",
    path: "/history/{history.wordpress-success}",
    mobile: true,
    waitFor: "Backup Details",
    actions: [
      { type: "click", text: "Browse files" },
      { type: "waitForText", text: "Browse backup files" },
      { type: "click", text: "wp-content/" },
      { type: "waitForText", text: "uploads/" },
      { type: "click", text: "uploads/" },
      { type: "waitForText", text: "2026/" },
      { type: "click", text: "2026/" },
      { type: "waitForText", text: "12/" },
      { type: "click", text: "12/" },
      { type: "waitForText", text: "product-launch.jpg" },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/product-launch.jpg"]',
      },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/newsletter-december.pdf"]',
      },
      {
        type: "click",
        selector:
          'input[aria-label="Select wp-content/uploads/2026/12/team-retreat.jpg"]',
      },
      { type: "scrollTo", selector: 'button:has-text("Restore selected")', block: "end" },
      { type: "wait", ms: 200 },
    ],
  },
  {
    file: "mobile-bro-space.png",
    path: "/settings?tab=bro",
    mobile: true,
    waitFor: "Basement NAS · bro",
  },
  {
    file: "mobile-nav.png",
    path: "/",
    mobile: true,
    theme: "dark",
    waitFor: "Backup status",
    actions: [
      { type: "click", selector: 'button:has-text("Toggle menu")' },
      { type: "waitForSelector", selector: '[role="dialog"]' },
      { type: "wait", ms: 400 },
    ],
  },
  {
    file: "mobile-backup-form.png",
    path: "/backups/new?recipe=server-path-local",
    mobile: true,
    waitFor: "Transfer",
    actions: [
      { type: "fill", selector: "#name", value: "WordPress site" },
      {
        type: "select",
        selector: "#from-server-select",
        value: "{servers.production}",
      },
      { type: "fill", selector: "#from-path", value: "/var/www/html" },
      { type: "click", selector: "#to-s3" },
      {
        type: "waitForSelector",
        selector: '#to-s3-select option[value]:not([value=""])',
        timeoutMs: 10_000,
      },
      { type: "select", selector: "#to-s3-select", value: "{s3.minio}" },
      { type: "fill", selector: "#to-path", value: "prod/wordpress/" },
      { type: "scrollTo", selector: "#from-path", block: "start" },
      { type: "scrollBy", y: -470 },
    ],
  },
]

export const SCREENSHOT_VIEWPORT = DESKTOP
export const MOBILE_VIEWPORT: ScreenshotViewport = { width: 390, height: 844 }
