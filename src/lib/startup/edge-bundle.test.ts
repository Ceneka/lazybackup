import { expect, test } from 'bun:test';
import path from 'path';

/**
 * Next compiles instrumentation.ts for Edge as well and only stubs
 * instrumentation.node.ts there (next.config.ts). One package or Node module
 * reached any other way breaks every page and the build, which tsc does not
 * notice.
 */
test('instrumentation.ts reaches Node modules only through instrumentation.node.ts', async () => {
  const src = path.resolve(import.meta.dir, '../..');
  const scanner = new Bun.Transpiler({ loader: 'ts' });
  const pending = [path.join(src, 'instrumentation.ts')];
  const seen = new Set(pending);
  const outside: string[] = [];
  for (const file of pending) {
    for (const { path: name } of scanner.scanImports(await Bun.file(file).text())) {
      if (name.endsWith('/instrumentation.node')) continue;
      if (!name.startsWith('.') && !name.startsWith('@/')) {
        outside.push(`${path.relative(src, file)} -> ${name}`);
        continue;
      }
      const target = name.startsWith('@/')
        ? path.join(src, name.slice(2))
        : path.resolve(path.dirname(file), name);
      const resolved = Bun.resolveSync(target, src);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        pending.push(resolved);
      }
    }
  }
  expect(outside).toEqual([]);
  expect(seen.size).toBeGreaterThan(1);
});
