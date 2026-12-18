#!/usr/bin/env bun
/**
 * Capture the LazyBro app screenshots for the landing page.
 *
 *   1. Start a disposable LazyBackup dev instance with
 *      ALLOW_PRIVATE_PEER_URLS=true (see landing/README.md → Screenshots) and
 *      start LazyBro from source against fresh scratch dirs:
 *
 *        cd bro
 *        LAZYBRO_DATA_DIR=$S/bro LAZYBRO_SHARE_DIR=$S/bro-share \
 *        LAZYBRO_PORT=3790 LAZYBRO_AUTOSTART=1 LAZYBRO_UPDATE_CHECK=0 \
 *        bun run src/main.ts
 *
 *   2. cd landing && BASE_URL=http://localhost:3917 \
 *        LAZYBRO_URL=http://127.0.0.1:3790 bunx --package playwright -- \
 *        sh -c 'NODE_PATH="$(dirname "$(dirname "$(command -v playwright)")")" \
 *                bun scripts/capture-lazybro.ts'
 *
 * The script creates a real invite on the disposable LazyBackup (friend "Sam"),
 * pairs a fresh LazyBro ("Alex") through its UI, captures the setup screen,
 * finishes the guided onboarding, then stages/ACKs real backups both ways
 * (Sam -> Alex and Alex's own folders -> Sam) before capturing Overview,
 * My backups and Settings.
 * Scratch paths are masked in the rendered DOM; nothing is faked in the API.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { chromium, type Browser, type Page } from "playwright"

const BASE_URL = (process.env.BASE_URL || "http://localhost:3917").replace(/\/+$/, "")
const LAZYBRO_URL = (process.env.LAZYBRO_URL || "http://127.0.0.1:3790").replace(/\/+$/, "")
const OUT_DIR = path.resolve(import.meta.dir, "..", "public", "screenshots")
const VIEWPORT = { width: 1280, height: 820 }
const SCALE = 2

/** Friend-side label shown in LazyBro (comes from the invite label, not the host row name). */
const FRIEND_NAME = "Sam"
/** LazyBro user name (becomes the host's peer row name). */
const LOCAL_NAME = "Alex"

/** Friendly paths shown instead of the disposable scratch directories. */
const SHARE_DISPLAY = "~/LazyBro/Sam"
const PHOTOS_DISPLAY = "~/Documents/Photos"
const TAXES_DISPLAY = "~/Documents/Taxes"
const HOME_DISPLAY = "/home/alex"

/**
 * Invite shown in the setup shot. The real one carries this machine's LAN
 * address, so the frame gets a look-alike pointing at a documentation host;
 * the real invite is filled in again right before Connect.
 */
const DISPLAY_INVITE = `lb1.${Buffer.from(
  JSON.stringify({
    v: 1,
    u: "https://lb.example.com",
    c: "K7QM-4XPV",
    s: "q3Vn8sYbT1fWcL0eRj6mKpA2xZuH9dGo",
    q: 25 * 1024 * 1024 * 1024,
    n: FRIEND_NAME,
  }),
  "utf8"
).toString("base64url")}`

const KEY_PASSPHRASE = "lazybro-demo-screenshots-key"
const GB = 1024 * 1024 * 1024
/** Prefer a realistic quota but never promise more free disk than this machine has. */
const QUOTA_PRESETS_GB = [50, 25, 20, 10, 5, 2, 1]

function log(message: string): void {
  console.log(`[lazybro-shots] ${message}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function requestJson<T = unknown>(
  url: string,
  init: RequestInit = {},
  label = url
): Promise<T> {
  const response = await fetch(url, init)
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`${label} failed: ${response.status} ${text.slice(0, 400)}`)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`${label} returned invalid JSON: ${text.slice(0, 200)}`)
  }
}

/** LazyBackup host API (the disposable instance is unprotected, so no cookie is needed). */
function hostApi<T = unknown>(
  apiPath: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  const method = options.method || "GET"
  return requestJson<T>(
    `${BASE_URL}${apiPath}`,
    {
      method,
      headers: options.body === undefined ? undefined : { "content-type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    },
    `${method} ${apiPath}`
  )
}

let lazybroToken = ""

/** LazyBro loopback API (token comes from the page the agent serves). */
async function lazybroApi<T = unknown>(
  apiPath: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  const method = options.method || "GET"
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-LazyBro-Token": lazybroToken,
  }
  if (method !== "GET") headers["X-LazyBro-CSRF"] = "1"
  return requestJson<T>(
    `${LAZYBRO_URL}${apiPath}`,
    {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    },
    `${method} ${apiPath}`
  )
}

async function waitForHttp(
  url: string,
  checkPath: string,
  name: string,
  timeoutMs = 120_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}${checkPath}`)
      if (response.ok) return
    } catch {
      // still starting
    }
    await sleep(1000)
  }
  throw new Error(`${name} did not answer at ${url}${checkPath} within ${timeoutMs / 1000}s`)
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  )
}

function isPrivateLanIpv4(address: string): boolean {
  const [a, b] = address.split(".").map(Number)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

function candidateLanAddresses(): string[] {
  const rows: Array<{ name: string; address: string; score: number }> = []
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (/^(lo|docker|br-|veth|virbr|vmnet|tun|tap|tailscale|wg)/i.test(name)) continue
    for (const entry of entries || []) {
      const family = String(entry.family)
      if (family !== "IPv4" && family !== "4") continue
      if (entry.internal || entry.address.startsWith("169.254.")) continue
      if (!isPrivateLanIpv4(entry.address)) continue
      let score = 10
      if (/^(en|eth|wlan|wl)/i.test(name)) score -= 5
      if (entry.address.startsWith("192.168.")) score -= 2
      rows.push({ name, address: entry.address, score })
    }
  }
  return rows.sort((a, b) => a.score - b.score).map((row) => row.address)
}

/**
 * LazyBro refuses loopback host URLs (its SSRF guard blocks 127.0.0.1/localhost),
 * so the invite must carry a real LAN address of this machine. The Next dev
 * server listens on all interfaces by default.
 */
async function resolveInviterUrl(): Promise<string> {
  const explicit = process.env.INVITER_URL?.trim().replace(/\/+$/, "")
  if (explicit) {
    await waitForHttp(explicit, "/api/health", "LazyBackup (INVITER_URL)", 15_000)
    return explicit
  }
  const base = new URL(BASE_URL)
  if (!isLoopbackHost(base.hostname)) {
    return BASE_URL
  }
  const port = base.port || (base.protocol === "https:" ? "443" : "80")
  const candidates = candidateLanAddresses().map((address) => `${base.protocol}//${address}:${port}`)
  for (const candidate of candidates) {
    try {
      const response = await fetch(`${candidate}/api/health`, { signal: AbortSignal.timeout(3000) })
      if (response.ok) return candidate
    } catch {
      // try the next interface
    }
  }
  throw new Error(
    `Could not reach LazyBackup at a LAN address (tried ${candidates.join(", ") || "none"}). ` +
      `LazyBro blocks localhost invites; make sure the dev server listens on 0.0.0.0 or set INVITER_URL=http://<lan-ip>:${port}.`
  )
}

function chooseQuotaGb(diskFreeBytes: number | null | undefined): number {
  if (typeof diskFreeBytes !== "number" || !Number.isFinite(diskFreeBytes) || diskFreeBytes <= 0) {
    return 50
  }
  for (const gb of QUOTA_PRESETS_GB) {
    if (gb * GB <= diskFreeBytes) return gb
  }
  return 1
}

/** Incompressible-looking fake bytes so archives have a believable non-zero size. */
function fakeBytes(size: number): Buffer {
  return randomBytes(size)
}

async function writeFakeFiles(
  dir: string,
  files: Array<{ name: string; bytes: number; text?: string }>
): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (const file of files) {
    const target = path.join(dir, file.name)
    await writeFile(target, file.text !== undefined ? file.text : fakeBytes(file.bytes))
  }
}

type FolderSeed = { path: string; files: Array<{ name: string; bytes: number; text?: string }> }

function photosFiles(): FolderSeed["files"] {
  return [
    { name: "IMG_1042.jpg", bytes: 1_100_000 },
    { name: "IMG_1043.jpg", bytes: 950_000 },
    { name: "IMG_1044.jpg", bytes: 800_000 },
  ]
}

function taxesFiles(): FolderSeed["files"] {
  return [
    { name: "tax-return-2025.pdf", bytes: 420_000 },
    {
      name: "receipts.csv",
      bytes: 0,
      text: [
        "date,description,amount",
        "2025-01-12,Office chair,249.00",
        "2025-02-03,External drive,119.00",
        "2025-03-18,Backup subscription,24.00",
        "2025-04-02,Printer paper,18.50",
        "",
      ].join("\n"),
    },
  ]
}

async function waitForText(page: Page, text: string, timeoutMs = 30_000): Promise<void> {
  await page.getByText(text, { exact: false }).first().waitFor({ state: "visible", timeout: timeoutMs })
}

async function waitForNoText(page: Page, text: string, timeoutMs = 30_000): Promise<void> {
  await page
    .waitForFunction((needle) => !document.body.innerText.includes(needle), text, {
      timeout: timeoutMs,
    })
}

/** Replace `from` with `to` in visible text and field values (screenshot-only). */
async function replaceText(page: Page, from: string, to: string): Promise<void> {
  if (!from || from === to) return
  await page.evaluate(
    ({ from, to }) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node) {
        if (node.nodeValue?.includes(from)) {
          node.nodeValue = node.nodeValue.split(from).join(to)
        }
        node = walker.nextNode()
      }
      for (const input of Array.from(document.querySelectorAll("input, textarea"))) {
        const field = input as HTMLInputElement
        if (field.value.includes(from)) field.value = field.value.split(from).join(to)
        if (field.placeholder?.includes(from)) {
          field.placeholder = field.placeholder.split(from).join(to)
        }
      }
    },
    { from, to }
  )
}

type PathMasks = {
  shareDir: string
  photosDir: string
  taxesDir: string
  homeDir: string
}

async function maskScratchPaths(page: Page, masks: PathMasks): Promise<void> {
  const pairs: Array<[string, string]> = [
    [masks.shareDir, SHARE_DISPLAY],
    [masks.photosDir, PHOTOS_DISPLAY],
    [masks.taxesDir, TAXES_DISPLAY],
    [masks.homeDir, HOME_DISPLAY],
  ]
  pairs.sort((a, b) => b[0].length - a[0].length)
  for (const [from, to] of pairs) {
    await replaceText(page, from, to)
  }
}

async function assertNoAlerts(page: Page, label: string): Promise<void> {
  const alerts = await page.locator('[role="alert"]').allInnerTexts()
  const visible = alerts.map((text) => text.trim()).filter(Boolean)
  if (visible.length > 0) {
    throw new Error(`unexpected error alert on ${label}: ${visible.join(" | ")}`)
  }
}

async function assertNoLoadingText(page: Page, label: string): Promise<void> {
  const text = await page.evaluate(() => document.body.innerText)
  const stale = [
    "Loading…",
    "Loading...",
    "Looking for folders",
    "Connecting…",
    "Saving…",
    "Starting…",
    "Backing up",
    "Checking in with",
  ].filter((needle) => text.includes(needle))
  if (stale.length > 0) {
    throw new Error(`transient loading text on ${label}: ${stale.join(", ")}`)
  }
}

async function screenshot(page: Page, file: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(250)
  await mkdir(OUT_DIR, { recursive: true })
  const target = path.join(OUT_DIR, file)
  await page.screenshot({
    path: target,
    type: "png",
    animations: "disabled",
    fullPage: false,
  })
  log(`wrote ${path.join("landing/public/screenshots", file)}`)
}

async function until<T>(
  label: string,
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 120_000,
  intervalMs = 300
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      last = await probe()
      lastError = null
      if (done(last)) return last
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  if (lastError) throw new Error(`${label} timed out: ${errorText(lastError)}`)
  throw new Error(`${label} timed out (last value: ${JSON.stringify(last)?.slice(0, 400)})`)
}

type LazyBroStatus = {
  version: string
  config: {
    shareDir: string
    label: string
    hostBaseUrl: string | null
    remoteLabel: string | null
    quotaBytes: number
    hostStoredBytes: number
    keyBackupConfirmedAt: string | null
    onboardingDone: boolean
    maxTransferKBps: number
  }
  sync: {
    lastPingAt: string | null
    lastSyncAt: string | null
    lastError: string | null
    hostReachable: boolean
    authRevoked: boolean
    needsAttention: boolean
    usedBytes: number
    quotaBytes: number
    consecutiveFailures: number
  }
  objects: Array<{ key: string; size: number; mtime: string }>
  diskFreeBytes: number | null
  own: { folders: number; keyConfirmed: boolean; runningJob: unknown }
}

type OwnState = {
  connected: boolean
  host: { name: string | null; usedBytes: number; quotaBytes: number; storeLimitBytes: number | null }
  key: { exists: boolean; recipient: string | null; confirmedAt: string | null }
  folders: Array<{ id: string; label: string; path: string; versions: { count: number; bytes: number } }>
  jobs: unknown[]
}

async function hostBackupRun(configId: string, name: string): Promise<Record<string, unknown>> {
  const started = await hostApi<{ success: boolean; historyId: string }>(
    `/api/backups/${encodeURIComponent(configId)}/run`,
    { method: "POST", body: {} }
  )
  if (!started.historyId) throw new Error(`run ${name} did not return a historyId`)
  return until(
    `backup "${name}"`,
    () => hostApi<Record<string, unknown>>(`/api/history/${encodeURIComponent(started.historyId)}`),
    (history) => history.status === "success" || history.status === "failed",
    180_000,
    300
  ).then((history) => {
    if (history.status !== "success") {
      const detail = String(history.errorMessage ?? history.error ?? history.logOutput ?? "").slice(-600)
      throw new Error(`backup "${name}" failed: ${detail}`)
    }
    return history
  })
}

async function main(): Promise<void> {
  log(`waiting for LazyBackup at ${BASE_URL}`)
  await waitForHttp(BASE_URL, "/api/health", "LazyBackup")
  log(`waiting for LazyBro at ${LAZYBRO_URL}`)
  await waitForHttp(LAZYBRO_URL, "/", "LazyBro")

  const auth = await hostApi<{ authEnabled?: boolean }>("/api/auth/status")
  if (auth.authEnabled) {
    throw new Error(
      "The LazyBackup instance at BASE_URL is password-protected. Start a fresh disposable instance (see landing/README.md → Screenshots)."
    )
  }

  const lazybroHtml = await fetch(`${LAZYBRO_URL}/`).then((response) => response.text())
  const tokenMatch = /const localApiToken = "([^"]+)"/.exec(lazybroHtml)
  if (!tokenMatch?.[1]) throw new Error("Could not read LazyBro's local API token from the page")
  lazybroToken = tokenMatch[1]

  const initialStatus = await lazybroApi<LazyBroStatus>("/api/status")
  if (initialStatus.config.hostBaseUrl) {
    throw new Error(
      "LazyBro is already paired. Start it with a fresh, empty LAZYBRO_DATA_DIR and LAZYBRO_SHARE_DIR so the setup and onboarding shots are real."
    )
  }
  if (initialStatus.own.folders > 0) {
    throw new Error("LazyBro already has My backups folders; use a fresh LAZYBRO_DATA_DIR for the shots.")
  }
  const shareDir = initialStatus.config.shareDir
  const scratchRoot = path.dirname(shareDir)
  // The agent runs on the real host; read its home folder from /api/folders so
  // masking also works when this capture script runs inside a Playwright image.
  const folderInfo = await lazybroApi<{
    folders: Array<{ path: string; label: string }>
  }>("/api/folders")
  const homeDir =
    folderInfo.folders.find((folder) => folder.label === "Home folder")?.path || os.homedir()
  const photosDir = path.join(scratchRoot, "Documents", "Photos")
  const taxesDir = path.join(scratchRoot, "Documents", "Taxes")

  const inviterUrl = await resolveInviterUrl()
  log(`LazyBackup LAN invite URL: ${inviterUrl}`)

  // ----- LazyBackup host setup (invite + age vault key + fake source files) -----
  await hostApi("/api/peers", {
    method: "POST",
    body: { action: "setBaseUrl", baseUrl: inviterUrl },
  })
  const quotaGb = chooseQuotaGb(initialStatus.diskFreeBytes)
  const invite = await hostApi<{ inviteCode: string }>("/api/peers", {
    method: "POST",
    body: { action: "createInvite", label: FRIEND_NAME, quotaGb },
  })
  log(`created invite for ${FRIEND_NAME} (${quotaGb} GB)`)

  const enc = await hostApi<{ configured?: boolean }>("/api/encryption")
  if (!enc.configured) {
    await hostApi("/api/encryption", {
      method: "POST",
      body: { action: "generate", label: FRIEND_NAME },
    })
    log("generated an age vault key for the disposable instance")
  }

  const storage = await hostApi<{ storageRoot: string }>("/api/backups/storage-root")
  const samRoot = path.join(path.dirname(storage.storageRoot), "sam-files")
  const samPhotos = path.join(samRoot, "Photos")
  const samTaxes = path.join(samRoot, "Taxes")
  await writeFakeFiles(samPhotos, photosFiles())
  await writeFakeFiles(samTaxes, taxesFiles())

  // ----- Launch browser: setup screen, pairing, guided onboarding -----
  const browser = await launchBrowser()
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: SCALE,
    colorScheme: "light",
    reducedMotion: "reduce",
  })
  const page = await context.newPage()
  const masks: PathMasks = { shareDir, photosDir, taxesDir, homeDir }

  try {
    await page.goto(LAZYBRO_URL, { waitUntil: "domcontentloaded", timeout: 60_000 })
    await waitForText(page, "Set up in 3 steps")
    await waitForNoText(page, "Loading…")
    await page.locator("#setup-name").fill(LOCAL_NAME)
    await page.locator("#setup-invite").fill(DISPLAY_INVITE)
    await page.locator("h1").click()
    // The centered setup column is ~67 px taller than the 820 px viewport;
    // scrolling 30 px keeps the header AND the "About LazyBro & quit" link
    // fully inside the frame with a few pixels of breathing room.
    await page.evaluate(() => window.scrollTo(0, 30))
    await assertNoAlerts(page, "lazybro-setup.png")
    await assertNoLoadingText(page, "lazybro-setup.png")
    await screenshot(page, "lazybro-setup.png")

    // Pair through the real UI with the real invite.
    await page.locator("#setup-invite").fill(invite.inviteCode)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    try {
      await page.waitForFunction(
        (name) => document.body.innerText.includes(`Connected to ${name}`),
        FRIEND_NAME,
        { timeout: 45_000 }
      )
    } catch (error) {
      const alerts = await page.locator('[role="alert"]').allInnerTexts()
      throw new Error(
        `LazyBro pairing did not finish: ${alerts.join(" | ") || errorText(error)}`
      )
    }
    log(`paired LazyBro with "${FRIEND_NAME}"`)

    // Guided onboarding: keep the current folder (step 2), leave autostart off
    // (step 3), pick 5 MB/s (step 4). The folder picker card is taller than the
    // 1280×820 viewport, so it is not captured as a screenshot.
    await page.getByRole("button", { name: "Next", exact: true }).click()
    await waitForText(page, "Choose the folder")
    await page.getByRole("button", { name: "Next", exact: true }).click()
    await waitForText(page, "Start LazyBro when I log in")
    await page.getByRole("button", { name: "Next", exact: true }).click()
    await waitForText(page, "Limit the speed")
    await page.locator("#onb-speed").selectOption("5120")
    await page.getByRole("button", { name: /all set/i }).click()
    await page.locator("#connection-title").waitFor({ state: "visible", timeout: 30_000 })
    await waitForText(page, `Connected to ${FRIEND_NAME}`)
    await until(
      "LazyBro onboarding",
      () => lazybroApi<LazyBroStatus>("/api/status"),
      (status) => status.config.onboardingDone === true && Boolean(status.config.hostBaseUrl),
      20_000,
      250
    )
    log("finished guided onboarding (speed 5 MB/s)")

    // ----- Sam's backups → Alex's LazyBro (mailbox pull/ACK) -----
    const peers = await hostApi<{
      peers: Array<{ id: string; name: string; status: string; transport: string }>
    }>("/api/peers")
    const alexPeer = peers.peers.find((peer) => peer.name === LOCAL_NAME) ?? peers.peers[0]
    if (!alexPeer) throw new Error("The paired LazyBro peer did not appear on the host")
    log(`host peer row: ${alexPeer.name} (${alexPeer.id})`)

    const samBackups: Array<{ name: string; destination: string; source: string }> = [
      { name: "Photos", destination: "photos", source: samPhotos },
      { name: "Taxes", destination: "taxes", source: samTaxes },
    ]
    for (const backup of samBackups) {
      const created = await hostApi<{ id: string }>("/api/backups", {
        method: "POST",
        body: {
          name: backup.name,
          sourceKind: "local",
          sourcePath: backup.source,
          sourceType: "path",
          destinationKind: "peer",
          destinationPeerId: alexPeer.id,
          destinationPath: backup.destination,
          schedule: "0 3 * * *",
          enabled: true,
          enableEncryption: true,
          enableDedup: false,
          deleteExtraneous: false,
          enableVersioning: false,
          versionsToKeep: 5,
          enableFileRetention: false,
          retentionMaxAge: 30,
          retentionMaxAgeUnit: "days",
          retentionMinKeep: 5,
        },
      })
      const history = await hostBackupRun(created.id, backup.name)
      log(
        `staged "${backup.name}" for mailbox delivery (${String(history.artifactPath ?? "?")})`
      )
    }

    // Alex pulls + ACKs both staged objects.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await lazybroApi("/api/sync", { method: "POST", body: {} })
      const status = await lazybroApi<LazyBroStatus>("/api/status")
      const keys = status.objects.map((object) => object.key)
      if (
        keys.includes("photos/photos.tar.gz.age") &&
        keys.includes("taxes/taxes.tar.gz.age") &&
        status.sync.usedBytes > 0
      ) {
        break
      }
      if (attempt === 2) {
        throw new Error(`LazyBro did not receive Sam's backups; objects: ${keys.join(", ") || "(none)"}`)
      }
      await sleep(1000)
    }
    const afterPull = await lazybroApi<LazyBroStatus>("/api/status")
    log(
      `LazyBro objects: ${afterPull.objects.map((object) => `${object.key} (${object.size} B)`).join(", ")}`
    )

    // ----- Alex's own folders → Sam's LazyBackup (key backup/confirm + versions) -----
    await writeFakeFiles(photosDir, photosFiles())
    await writeFakeFiles(taxesDir, taxesFiles())

    const exported = await lazybroApi<{ filename: string; content: string }>("/api/own/key/export", {
      method: "POST",
      body: { passphrase: KEY_PASSPHRASE },
    })
    await lazybroApi("/api/own/key/verify-file", {
      method: "POST",
      body: { content: exported.content, passphrase: KEY_PASSPHRASE },
    })
    log("backup key exported and confirmed through the loopback API")

    const ownFolders = [
      {
        path: photosDir,
        label: "Photos",
        keep: 3,
        schedule: { kind: "daily", time: "03:00" },
      },
      {
        path: taxesDir,
        label: "Taxes",
        keep: 5,
        schedule: { kind: "every", hours: 12 },
      },
    ]
    for (const input of ownFolders) {
      let folder: { id: string }
      try {
        folder = await lazybroApi<{ id: string }>("/api/own/folders", {
          method: "POST",
          body: input,
        })
      } catch (error) {
        if (/doesn.t exist/i.test(errorText(error))) {
          throw new Error(
            `${errorText(error)} — the fake files were written on this process's filesystem, ` +
              `but LazyBro looks on the host. When running inside Docker, mount the scratch ` +
              `directory ${scratchRoot} at the same path inside the container.`
          )
        }
        throw error
      }
      const started = await lazybroApi<{ jobId: string }>(
        `/api/own/folders/${encodeURIComponent(folder.id)}/backup`,
        { method: "POST", body: {} }
      )
      const finished = await until(
        `own backup "${input.label}"`,
        () => lazybroApi<{ state: string; error: string | null }>(`/api/own/jobs/${encodeURIComponent(started.jobId)}`),
        (job) => job.state === "done" || job.state === "failed",
        180_000,
        250
      )
      if (finished.state !== "done") {
        throw new Error(`own backup "${input.label}" failed: ${finished.error || "unknown error"}`)
      }
      log(`own backup "${input.label}" completed`)
    }

    // Refresh host-reported storage numbers and wait for the host to hold the versions.
    let ownState = await lazybroApi<OwnState>("/api/own/state")
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await lazybroApi("/api/sync", { method: "POST", body: {} })
      ownState = await lazybroApi<OwnState>("/api/own/state")
      const versionsReady = ownState.folders.every((folder) => folder.versions.count >= 1)
      if (versionsReady && ownState.host.usedBytes > 0) break
      if (attempt === 3) {
        throw new Error(
          `own backups are not reflected in LazyBro state: ${JSON.stringify({
            folders: ownState.folders.map((f) => ({ label: f.label, versions: f.versions })),
            host: ownState.host,
          })}`
        )
      }
      await sleep(1000)
    }
    const afterOwn = await lazybroApi<LazyBroStatus>("/api/status")
    if (!afterOwn.sync.hostReachable) {
      throw new Error(`LazyBro cannot reach Sam's LazyBackup: ${afterOwn.sync.lastError || "unknown error"}`)
    }
    log(
      `Alex's backups on Sam: ${ownState.host.usedBytes} B across ${ownState.folders.length} folders`
    )

    // ----- Overview -----
    await page.goto(LAZYBRO_URL, { waitUntil: "domcontentloaded", timeout: 60_000 })
    await page.locator("#connection-title").waitFor({ state: "visible", timeout: 30_000 })
    await waitForText(page, `Connected to ${FRIEND_NAME}`)
    await waitForText(page, "All caught up.")
    await waitForText(page, "Stored backups")
    await waitForText(page, "photos/photos.tar.gz.age")
    await waitForText(page, "taxes/taxes.tar.gz.age")
    await waitForText(page, "Open My backups")
    await page.getByText(/2 folders · Last backup/).waitFor({ state: "visible", timeout: 20_000 })
    await waitForNoText(page, "Loading…")
    await maskScratchPaths(page, masks)
    // Screenshot-only crop: the secondary "About this folder" card starts below
    // the 820 px fold; hide it so the 1280×820 frame ends cleanly after Stored
    // backups instead of cutting the card mid-sentence.
    await page.evaluate(() => {
      const card = document.querySelector('section[aria-labelledby="folder-info-title"]')
      if (card) (card as HTMLElement).style.display = "none"
    })
    await assertNoAlerts(page, "lazybro-overview.png")
    await assertNoLoadingText(page, "lazybro-overview.png")
    await screenshot(page, "lazybro-overview.png")

    // ----- My backups -----
    await page.getByRole("tab", { name: "My backups" }).click()
    await waitForText(page, `Space on ${FRIEND_NAME}`)
    await waitForText(page, "Photos")
    await waitForText(page, "Taxes")
    await page.getByText(new RegExp(`On ${FRIEND_NAME}: .+ of .+`)).waitFor({ state: "visible", timeout: 20_000 })
    await page.getByText(/1 version ·/).first().waitFor({ state: "visible", timeout: 20_000 })
    await waitForText(page, "Back up automatically")
    await waitForNoText(page, "Loading…")
    await maskScratchPaths(page, masks)
    // Frame both folder cards in full: scroll just past the Folders header card.
    // A little extra bottom padding lets the scroll land exactly on that card's
    // bottom edge, so neither folder card is clipped.
    await page.evaluate(() => {
      document.body.style.paddingBottom = "100px"
      const foldersCard = document.querySelector('section[aria-labelledby="my-folders-title"]')
      const target = foldersCard
        ? Math.ceil(foldersCard.getBoundingClientRect().bottom + window.scrollY)
        : 473
      window.scrollTo(0, target)
    })
    await assertNoAlerts(page, "lazybro-my-backups.png")
    await assertNoLoadingText(page, "lazybro-my-backups.png")
    await screenshot(page, "lazybro-my-backups.png")

    // ----- Settings -----
    await page.getByRole("tab", { name: "Settings" }).click()
    await waitForText(page, "Folder")
    await waitForText(page, "Transfer speed")
    await waitForText(page, "Start LazyBro when I log in")
    await page.getByRole("button", { name: "Export key file" }).waitFor({ state: "visible", timeout: 20_000 })
    const speedValue = await page.locator("#speed-select").inputValue()
    if (speedValue !== "5120") {
      throw new Error(`Settings speed select shows "${speedValue}" instead of 5 MB/s (5120)`)
    }
    await waitForNoText(page, "Loading…")
    await maskScratchPaths(page, masks)
    // Scroll 30 px so the "Your name" card ends exactly at the fold instead of
    // being sliced in half, while the connection header stays fully visible.
    await page.evaluate(() => window.scrollTo(0, 30))
    await assertNoAlerts(page, "lazybro-settings.png")
    await assertNoLoadingText(page, "lazybro-settings.png")
    await screenshot(page, "lazybro-settings.png")

    log("done — wrote lazybro-setup, lazybro-overview, lazybro-my-backups, lazybro-settings")
  } finally {
    await page.close().catch(() => {})
    await context.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true })
  } catch (bundledError) {
    // The bunx Playwright build may expect a newer browser than the cache has.
    // Fall back to a local Chrome/Chromium, which renders identically here.
    const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    const candidates = [
      explicit,
      typeof Bun !== "undefined" ? Bun.which("google-chrome") : null,
      typeof Bun !== "undefined" ? Bun.which("google-chrome-stable") : null,
      typeof Bun !== "undefined" ? Bun.which("chromium") : null,
      typeof Bun !== "undefined" ? Bun.which("chromium-browser") : null,
    ].filter((value): value is string => Boolean(value))

    for (const executablePath of candidates) {
      try {
        log(`bundled Chromium unavailable — using ${executablePath}`)
        return await chromium.launch({
          headless: true,
          executablePath,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
        })
      } catch {
        // try the next executable
      }
    }
    throw bundledError
  }
}

await main()
