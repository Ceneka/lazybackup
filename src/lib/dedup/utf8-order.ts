/**
 * Order strings by their UTF-8 bytes (= Unicode code point order) without
 * encoding them. JavaScript's `<` compares UTF-16 code units, which puts
 * astral characters (surrogate pairs, U+D800–U+DFFF) before U+E000–U+FFFF;
 * UTF-8 puts them after. Remapping each differing unit fixes that:
 * surrogates move above U+FFFF's range and U+E000–U+FFFF move down by 0x800,
 * so the result matches `Buffer.compare(Buffer.from(a), Buffer.from(b))` for
 * well-formed strings. Distinct strings never compare equal (lone surrogates
 * keep their own value instead of collapsing to U+FFFD).
 */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800) x += x <= 0xdfff ? 0x2000 : -0x800;
    if (y >= 0xd800) y += y <= 0xdfff ? 0x2000 : -0x800;
    return x - y;
  }
  return a.length - b.length;
}
