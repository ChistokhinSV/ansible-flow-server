// AFS-367: a zip made in a test, with only what the pages read of one (its names).

/** A zip's names as its central directory holds them (the page reads no more of it). */
export function zipOf(names: string[]): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder();
  const parts: number[] = [];
  const u16 = (n: number) => parts.push(n & 0xff, (n >> 8) & 0xff);
  const u32 = (n: number) => parts.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24);
  // A local header first, as every zip starts (PK, 3, 4).
  u32(0x04034b50);
  for (let i = 0; i < 26; i++) parts.push(0);
  const start = parts.length;
  for (const name of names) {
    const bytes = text.encode(name);
    u32(0x02014b50);
    for (let i = 0; i < 24; i++) parts.push(0);
    u16(bytes.length);
    u16(0);
    u16(0);
    for (let i = 0; i < 12; i++) parts.push(0);
    parts.push(...bytes);
  }
  const size = parts.length - start;
  u32(0x06054b50);
  u16(0);
  u16(0);
  u16(names.length);
  u16(names.length);
  u32(size);
  u32(start);
  u16(0);
  return new Uint8Array(parts);
}
