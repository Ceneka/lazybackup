/**
 * Standalone chunker benchmark (outside CI).
 * Usage: bun run scripts/dedup-bench.ts [totalMiB=400] [pieceKiB=1024]
 */
import { chunkStream } from '../src/lib/dedup/chunker';

const totalMiB = Number(process.argv[2] ?? 400);
const pieceKiB = Number(process.argv[3] ?? 1024);
const totalBytes = totalMiB * 1024 * 1024;
const pieceBytes = pieceKiB * 1024;

const base = new Uint8Array(pieceBytes);
let state = 0x9e3779b9;
for (let i = 0; i < pieceBytes; i += 1) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  base[i] = state & 0xff;
}

async function* source(): AsyncGenerator<Uint8Array> {
  let sent = 0;
  let tick = 0;
  while (sent < totalBytes) {
    const len = Math.min(pieceBytes, totalBytes - sent);
    // Small per-piece variation so boundaries are not identical every piece.
    base[0] = tick & 0xff;
    base[pieceBytes >> 1] = (tick * 7) & 0xff;
    yield len === pieceBytes ? base : base.subarray(0, len);
    sent += len;
    tick += 1;
  }
}

const started = performance.now();
let chunks = 0;
let bytes = 0;
for await (const chunk of chunkStream(source())) {
  chunks += 1;
  bytes += chunk.length;
}
const seconds = (performance.now() - started) / 1000;
const mib = bytes / (1024 * 1024);
console.log(
  `Chunked ${mib.toFixed(1)} MiB into ${chunks} chunks in ${seconds.toFixed(2)}s = ${(mib / seconds).toFixed(1)} MiB/s`
);
