// Builds the LazyBro web UI into ONE self-contained page: CSS and JS inlined, no
// external requests (the served CSP forbids them). The output is committed at
// src/ui/index.html, which main.ts embeds with `with { type: "text" }`.
//
//   bun run build:ui
//
// Pipeline: Tailwind CLI (v4) compiles ui/src/styles.css, Bun.build bundles
// ui/src/main.tsx as one IIFE, then both are spliced into ui/index.html.

import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  hashMarkerComment,
  UI_OUTPUT_FILE,
  UI_SOURCE_DIR,
  uiSourceHash,
} from './ui-source';

const BRO_DIR = path.resolve(import.meta.dir, '..');
const TEMPLATE = path.join(UI_SOURCE_DIR, 'index.html');
const STYLES = path.join(UI_SOURCE_DIR, 'src', 'styles.css');
const ENTRY = path.join(UI_SOURCE_DIR, 'src', 'main.tsx');
const TAILWIND_BIN = path.join(BRO_DIR, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');

function fail(message: string): never {
  console.error(`build:ui: ${message}`);
  process.exit(1);
}

async function compileCss(): Promise<string> {
  const proc = Bun.spawn([process.execPath, TAILWIND_BIN, '-i', STYLES, '--minify'], {
    cwd: BRO_DIR,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [css, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) fail(`tailwind failed (${code})\n${err}`);
  return css.trim();
}

async function compileJs(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: 'browser',
    format: 'iife',
    minify: true,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    fail('bundling the UI failed');
  }
  if (result.outputs.length !== 1) fail(`expected one JS output, got ${result.outputs.length}`);
  return await result.outputs[0].text();
}

// Inline text is parsed as raw text up to the matching end tag, so these
// sequences must never appear literally inside the spliced blocks.
function escapeScript(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function escapeStyle(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

const [css, js] = await Promise.all([compileCss(), compileJs()]);
const template = readFileSync(TEMPLATE, 'utf8');

for (const marker of ['<!--LAZYBRO_STYLE-->', '<!--LAZYBRO_SCRIPT-->', '<!--LAZYBRO_HASH-->']) {
  if (!template.includes(marker)) fail(`template is missing ${marker}`);
}

// Replacer functions: the bundle may contain "$&"-style sequences.
const html = template
  .replace('<!--LAZYBRO_HASH-->', () => hashMarkerComment(uiSourceHash()))
  .replace('<!--LAZYBRO_STYLE-->', () => `<style>${escapeStyle(css)}</style>`)
  .replace('<!--LAZYBRO_SCRIPT-->', () => `<script>${escapeScript(js)}</script>`);

writeFileSync(UI_OUTPUT_FILE, html.endsWith('\n') ? html : `${html}\n`);
console.log(
  `build:ui: wrote ${path.relative(BRO_DIR, UI_OUTPUT_FILE)} (${(html.length / 1024).toFixed(1)} KiB)`
);
