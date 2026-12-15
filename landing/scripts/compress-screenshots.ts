/**
 * Shrinks landing/public/screenshots/*.png in place with palette quantization
 * (pngquant-style, via the sharp copy Next.js already installs). A file is only
 * rewritten when the result is smaller. Run after capture/compose:
 *
 *   cd landing && bun scripts/compress-screenshots.ts [file.png ...]
 */

import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import sharp from "sharp"

const DIR = path.resolve(import.meta.dir, "../public/screenshots")

const args = process.argv.slice(2)
const files = args.length
  ? args.map((f) => path.basename(f))
  : (await readdir(DIR)).filter((f) => f.endsWith(".png")).sort()

let before = 0
let after = 0
for (const file of files) {
  const full = path.join(DIR, file)
  const input = await readFile(full)
  const output = await sharp(input)
    .png({ palette: true, quality: 90, effort: 10, compressionLevel: 9, dither: 0.6 })
    .toBuffer()
  before += input.length
  if (output.length < input.length) {
    await writeFile(full, output)
    after += output.length
    console.log(`${file}: ${kb(input.length)} → ${kb(output.length)}`)
  } else {
    after += input.length
    console.log(`${file}: kept (${kb(input.length)})`)
  }
}
console.log(`total: ${kb(before)} → ${kb(after)}`)

function kb(n: number): string {
  return `${Math.round(n / 1024)} KB`
}
