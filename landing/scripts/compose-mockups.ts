/**
 * Composes marketing mockups (browser window + phone frames) from the raw
 * captures in landing/public/screenshots. Run after capture-screenshots.ts;
 * same Playwright setup (see landing/README.md → "Screenshots").
 *
 * Writes:
 *   mockup-hero.png        desktop dashboard in a browser frame + phone overlap
 *   mockup-hero-dark.png   same, dark theme
 *   mockup-phones.png      three phones: dashboard, failed run, Bro Space
 */

import { readFile } from "node:fs/promises"
import path from "node:path"
import { chromium } from "playwright"

const DIR = path.resolve(import.meta.dir, "../public/screenshots")

async function dataUri(file: string): Promise<string> {
  const buf = await readFile(path.join(DIR, file))
  return `data:image/png;base64,${buf.toString("base64")}`
}

const CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
.stage { position: relative; overflow: hidden; }
.light { background: radial-gradient(1200px 700px at 15% 0%, #d1fae5 0%, transparent 60%),
                     radial-gradient(1000px 700px at 100% 100%, #cffafe 0%, transparent 55%), #f8fafc; }
.dark  { background: radial-gradient(1200px 700px at 15% 0%, #064e3b 0%, transparent 60%),
                     radial-gradient(1000px 700px at 100% 100%, #164e63 0%, transparent 55%), #020617; }
.browser { position: absolute; border-radius: 14px; overflow: hidden;
  box-shadow: 0 40px 80px -20px rgba(2,6,23,.35), 0 0 0 1px rgba(15,23,42,.08); background: #fff; }
.dark .browser { box-shadow: 0 40px 80px -20px rgba(0,0,0,.7), 0 0 0 1px rgba(148,163,184,.18); background: #0b1120; }
.bar { height: 44px; display: flex; align-items: center; gap: 8px; padding: 0 16px; background: #f1f5f9; border-bottom: 1px solid #e2e8f0; }
.dark .bar { background: #111827; border-bottom-color: #1f2937; }
.dot { width: 12px; height: 12px; border-radius: 50%; }
.url { margin-left: 18px; flex: 1; max-width: 520px; height: 26px; border-radius: 8px; background: #fff;
  color: #64748b; font-size: 13px; display: flex; align-items: center; padding: 0 12px; }
.dark .url { background: #1f2937; color: #94a3b8; }
.browser img { display: block; width: 100%; }
.phone { position: absolute; border-radius: 56px; padding: 12px; background: #0f172a;
  box-shadow: 0 50px 90px -25px rgba(2,6,23,.55), inset 0 0 0 2px #334155; }
.phone .screen { position: relative; border-radius: 44px; overflow: hidden; background: #fff; }
.phone .screen img { display: block; width: 100%; }
.phone .island { position: absolute; top: 11px; left: 50%; transform: translateX(-50%);
  width: 96px; height: 28px; border-radius: 18px; background: #000; z-index: 2; }
.phone .status { height: 50px; display: flex; align-items: center; justify-content: space-between;
  padding: 0 30px 0 34px; font-size: 15px; font-weight: 600; color: #0f172a; background: #fff; }
.phone .status.dark { color: #f8fafc; background: #020617; }
.phone .status .icons { display: flex; gap: 6px; align-items: center; }
.phone .status .batt { width: 24px; height: 12px; border-radius: 3px; border: 1.5px solid currentColor; position: relative; }
.phone .status .batt::after { content: ""; position: absolute; inset: 1.5px; right: 5px; border-radius: 1px; background: currentColor; }
`

function browser(src: string, opts: { left: number; top: number; width: number }): string {
  return `<div class="browser" style="left:${opts.left}px;top:${opts.top}px;width:${opts.width}px">
    <div class="bar">
      <span class="dot" style="background:#f87171"></span>
      <span class="dot" style="background:#fbbf24"></span>
      <span class="dot" style="background:#34d399"></span>
      <span class="url">lazybackup.example.com</span>
    </div>
    <img src="${src}" />
  </div>`
}

function phone(
  src: string,
  opts: { left: number; top: number; width: number; rotate?: number; dark?: boolean }
): string {
  const rot = opts.rotate ? `transform:rotate(${opts.rotate}deg);` : ""
  return `<div class="phone" style="left:${opts.left}px;top:${opts.top}px;width:${opts.width}px;${rot}">
    <div class="screen"><div class="island"></div>
      <div class="status${opts.dark ? " dark" : ""}"><span>9:41</span>
        <span class="icons"><span style="font-size:12px;letter-spacing:-1px">▂▄▆</span><span class="batt"></span></span>
      </div>
      <img src="${src}" />
    </div>
  </div>`
}

async function main(): Promise<void> {
  const browserApp = await chromium.launch({ headless: true })
  const page = await browserApp.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })

  const shots = {
    dash: await dataUri("dashboard.png"),
    dashDark: await dataUri("dashboard-dark.png"),
    mDash: await dataUri("mobile-dashboard.png"),
    mDashDark: await dataUri("mobile-dashboard-dark.png"),
    mFail: await dataUri("mobile-history-detail.png"),
    mBro: await dataUri("mobile-bro-space.png"),
    mHistory: await dataUri("mobile-history.png"),
  }

  const jobs: Array<{ file: string; width: number; height: number; html: string }> = [
    {
      file: "mockup-hero.png",
      width: 1600,
      height: 1000,
      html: `<div class="stage light" style="width:1600px;height:1000px">
        ${browser(shots.dash, { left: 80, top: 90, width: 1200 })}
        ${phone(shots.mHistory, { left: 1170, top: 220, width: 340 })}
      </div>`,
    },
    {
      file: "mockup-hero-dark.png",
      width: 1600,
      height: 1000,
      html: `<div class="stage dark" style="width:1600px;height:1000px">
        ${browser(shots.dashDark, { left: 80, top: 90, width: 1200 })}
        ${phone(shots.mDashDark, { left: 1170, top: 220, width: 340, dark: true })}
      </div>`,
    },
    {
      file: "mockup-phones.png",
      width: 1600,
      height: 1000,
      html: `<div class="stage light" style="width:1600px;height:1000px">
        ${phone(shots.mDash, { left: 230, top: 120, width: 340, rotate: -6 })}
        ${phone(shots.mFail, { left: 630, top: 60, width: 340, dark: true })}
        ${phone(shots.mBro, { left: 1030, top: 120, width: 340, rotate: 6 })}
      </div>`,
    },
  ]

  for (const job of jobs) {
    await page.setViewportSize({ width: job.width, height: job.height })
    await page.setContent(`<!doctype html><html><head><style>${CSS}</style></head><body>${job.html}</body></html>`)
    await page.waitForLoadState("load")
    await page.screenshot({ path: path.join(DIR, job.file), type: "png" })
    console.log(`[mockups] wrote landing/public/screenshots/${job.file}`)
  }

  await browserApp.close()
}

await main()
