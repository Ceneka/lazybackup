/**
 * Append-only store of fixed-size packed chunk refs (see `PACKED_REF_*` in
 * `land.ts`): `rawSize` u32 LE + 32-byte id [+ 32-byte plaintext sha256].
 *
 * Records live in fixed pages, so growth never copies what is already stored
 * and a run of records may span pages ({@link RefArena.segments} yields one
 * subarray per page). `truncate` drops a tentative tail (a catalogued file
 * that turned out not to be reusable) and keeps the pages for reuse. A record
 * costs exactly its bytes: no JS object per ref.
 */
const PAGE_RECORDS = 32_768;

export class RefArena {
  readonly recordBytes: number;
  private readonly pageBytes: number;
  private pages: Uint8Array[] = [];
  private count = 0;

  constructor(recordBytes: number) {
    if (!Number.isInteger(recordBytes) || recordBytes < 36) {
      throw new Error(`Invalid packed ref size: ${recordBytes}`);
    }
    this.recordBytes = recordBytes;
    this.pageBytes = PAGE_RECORDS * recordBytes;
  }

  /** Number of records stored. */
  get length(): number {
    return this.count;
  }

  private slot(): { page: Uint8Array; offset: number } {
    const pageIndex = Math.floor(this.count / PAGE_RECORDS);
    if (pageIndex === this.pages.length) this.pages.push(new Uint8Array(this.pageBytes));
    return {
      page: this.pages[pageIndex]!,
      offset: (this.count % PAGE_RECORDS) * this.recordBytes,
    };
  }

  /** Append one ref (copies the id/plaintext digest bytes). */
  push(
    rawSize: number,
    id: Uint8Array,
    idOffset: number,
    plainSha256: Uint8Array,
    plainOffset: number
  ): void {
    const { page, offset } = this.slot();
    page[offset] = rawSize & 0xff;
    page[offset + 1] = (rawSize >>> 8) & 0xff;
    page[offset + 2] = (rawSize >>> 16) & 0xff;
    page[offset + 3] = (rawSize >>> 24) & 0xff;
    page.set(id.subarray(idOffset, idOffset + 32), offset + 4);
    if (this.recordBytes > 36) {
      page.set(plainSha256.subarray(plainOffset, plainOffset + 32), offset + 36);
    }
    this.count += 1;
  }

  /** Append whole records (`records.byteLength` must be a multiple of the record size). */
  pushRecords(records: Uint8Array): void {
    if (records.byteLength % this.recordBytes !== 0) {
      throw new Error('Packed refs must be whole records');
    }
    let read = 0;
    while (read < records.byteLength) {
      const { page, offset } = this.slot();
      const take = Math.min(records.byteLength - read, this.pageBytes - offset);
      page.set(records.subarray(read, read + take), offset);
      read += take;
      this.count += take / this.recordBytes;
    }
  }

  /** Drop every record from `length` on (pages are kept). */
  truncate(length: number): void {
    if (!Number.isInteger(length) || length < 0 || length > this.count) {
      throw new Error(`Invalid ref arena length: ${length}`);
    }
    this.count = length;
  }

  /** Subarrays (no copy) covering records `[start, start + count)`, one per page. */
  *segments(start: number, count: number): Generator<Uint8Array> {
    if (start < 0 || count < 0 || start + count > this.count) {
      throw new Error('Ref arena range out of bounds');
    }
    let index = start;
    const end = start + count;
    while (index < end) {
      const pageIndex = Math.floor(index / PAGE_RECORDS);
      const within = index % PAGE_RECORDS;
      const take = Math.min(end - index, PAGE_RECORDS - within);
      const page = this.pages[pageIndex]!;
      yield page.subarray(within * this.recordBytes, (within + take) * this.recordBytes);
      index += take;
    }
  }
}
