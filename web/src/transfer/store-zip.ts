/**
 * Streaming STORE-mode ZIP (with ZIP64 support) writer.
 * Uses data descriptors after each entry so file sizes / CRCs are written
 * incrementally without buffering files in memory, while patching sizes/CRC
 * in the central directory and supports multi-GB archives.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.byteLength; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export type ZipWriteAt = (offset: number, data: Uint8Array) => Promise<void> | void;

interface ZipEntryMeta {
  nameBytes: Uint8Array;
  localHeaderOffset: number;
  crc32: number;
  size: number;
  dosTime: number;
  dosDate: number;
  usesZip64: boolean;
}

const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
const textEncoder = new TextEncoder();

function encodeDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export class StreamingStoreZipWriter {
  private readonly entries: ZipEntryMeta[] = [];
  private cursor = 0;
  private activeEntry: ZipEntryMeta | null = null;
  private finalized = false;

  constructor(private readonly writeAt: ZipWriteAt) {}

  get currentSize(): number {
    return this.cursor;
  }

  async beginEntry(relativePath: string, expectedSize: number, modifiedAt = new Date()): Promise<void> {
    if (this.finalized) throw new Error('ZIP archive already finalized');
    if (this.activeEntry) throw new Error('Previous ZIP entry was not ended');

    const normalized = relativePath.replace(/^\/+/, '');
    const nameBytes = textEncoder.encode(normalized);
    const { dosTime, dosDate } = encodeDosTimeDate(modifiedAt);
    const usesZip64 = expectedSize >= U32_MAX || this.cursor >= U32_MAX;
    const localHeaderOffset = this.cursor;

    // Local File Header (30 bytes + filename + optional 20-byte ZIP64 extra field)
    // We use bit 3 (0x0008) data descriptor + bit 11 (0x0800) UTF-8 filename.
    // Wait: data descriptor with ZIP64 uses 8-byte sizes; writing actual size & CRC
    // directly into local header on endEntry when using random-access writeAt avoids
    // ambiguous 32/64-bit data descriptor parsing in strict unzip tools!
    const extraLen = usesZip64 ? 20 : 0;
    const header = new Uint8Array(30 + nameBytes.byteLength + extraLen);
    const view = new DataView(header.buffer);

    view.setUint32(0, 0x04034b50, true); // Local file header signature
    view.setUint16(4, usesZip64 ? 45 : 20, true); // Version needed
    view.setUint16(6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(8, 0, true); // Compression method: 0 (STORE)
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, 0, true); // CRC-32 placeholder (patched on endEntry)
    view.setUint32(18, usesZip64 ? U32_MAX : 0, true); // Compressed size placeholder
    view.setUint32(22, usesZip64 ? U32_MAX : 0, true); // Uncompressed size placeholder
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, extraLen, true);
    header.set(nameBytes, 30);

    if (usesZip64) {
      const exOffset = 30 + nameBytes.byteLength;
      view.setUint16(exOffset, 0x0001, true); // ZIP64 extended info tag
      view.setUint16(exOffset + 2, 16, true); // Data size
      view.setBigUint64(exOffset + 4, 0n, true);
      view.setBigUint64(exOffset + 12, 0n, true);
    }

    await this.writeAt(this.cursor, header);
    this.cursor += header.byteLength;

    this.activeEntry = {
      nameBytes,
      localHeaderOffset,
      crc32: 0,
      size: 0,
      dosTime,
      dosDate,
      usesZip64,
    };
  }

  async writeChunk(chunk: Uint8Array): Promise<void> {
    if (!this.activeEntry) throw new Error('No active ZIP entry');
    if (chunk.byteLength === 0) return;

    await this.writeAt(this.cursor, chunk);
    this.cursor += chunk.byteLength;
    this.activeEntry.size += chunk.byteLength;
    this.activeEntry.crc32 = crc32Update(this.activeEntry.crc32, chunk);
  }

  async endEntry(): Promise<void> {
    const entry = this.activeEntry;
    if (!entry) throw new Error('No active ZIP entry');

    // Patch CRC-32 and sizes directly inside the Local File Header.
    const patch = new Uint8Array(12);
    const pv = new DataView(patch.buffer);
    pv.setUint32(0, entry.crc32 >>> 0, true);
    if (entry.usesZip64 || entry.size >= U32_MAX) {
      entry.usesZip64 = true;
      pv.setUint32(4, U32_MAX, true);
      pv.setUint32(8, U32_MAX, true);
      await this.writeAt(entry.localHeaderOffset + 14, patch);

      const exPatch = new Uint8Array(16);
      const ev = new DataView(exPatch.buffer);
      ev.setBigUint64(0, BigInt(entry.size), true);
      ev.setBigUint64(8, BigInt(entry.size), true);
      await this.writeAt(entry.localHeaderOffset + 30 + entry.nameBytes.byteLength + 4, exPatch);
    } else {
      pv.setUint32(4, entry.size >>> 0, true);
      pv.setUint32(8, entry.size >>> 0, true);
      await this.writeAt(entry.localHeaderOffset + 14, patch);
    }

    this.entries.push(entry);
    this.activeEntry = null;
  }

  async finalize(): Promise<number> {
    if (this.finalized) return this.cursor;
    if (this.activeEntry) {
      await this.endEntry();
    }
    this.finalized = true;

    const cdStartOffset = this.cursor;
    for (const entry of this.entries) {
      const needZip64Fields = entry.usesZip64 || entry.size >= U32_MAX || entry.localHeaderOffset >= U32_MAX;
      let zip64PayloadBytes = 0;
      if (needZip64Fields) {
        if (entry.size >= U32_MAX) zip64PayloadBytes += 16;
        if (entry.localHeaderOffset >= U32_MAX) zip64PayloadBytes += 8;
      }
      const extraLen = zip64PayloadBytes > 0 ? 4 + zip64PayloadBytes : 0;

      const cd = new Uint8Array(46 + entry.nameBytes.byteLength + extraLen);
      const view = new DataView(cd.buffer);

      view.setUint32(0, 0x02014b50, true); // Central directory signature
      view.setUint16(4, needZip64Fields ? 45 : 20, true); // Version made by
      view.setUint16(6, needZip64Fields ? 45 : 20, true); // Version needed
      view.setUint16(8, 0x0800, true); // UTF-8 filename flag
      view.setUint16(10, 0, true); // Method: STORE
      view.setUint16(12, entry.dosTime, true);
      view.setUint16(14, entry.dosDate, true);
      view.setUint32(16, entry.crc32 >>> 0, true);
      view.setUint32(20, entry.size >= U32_MAX ? U32_MAX : entry.size >>> 0, true);
      view.setUint32(24, entry.size >= U32_MAX ? U32_MAX : entry.size >>> 0, true);
      view.setUint16(28, entry.nameBytes.byteLength, true);
      view.setUint16(30, extraLen, true);
      view.setUint16(32, 0, true); // File comment length
      view.setUint16(34, 0, true); // Disk number start
      view.setUint16(36, 0, true); // Internal attrs
      view.setUint32(38, 0, true); // External attrs
      view.setUint32(42, entry.localHeaderOffset >= U32_MAX ? U32_MAX : entry.localHeaderOffset >>> 0, true);
      cd.set(entry.nameBytes, 46);

      if (extraLen > 0) {
        let p = 46 + entry.nameBytes.byteLength;
        view.setUint16(p, 0x0001, true);
        view.setUint16(p + 2, zip64PayloadBytes, true);
        p += 4;
        if (entry.size >= U32_MAX) {
          view.setBigUint64(p, BigInt(entry.size), true);
          view.setBigUint64(p + 8, BigInt(entry.size), true);
          p += 16;
        }
        if (entry.localHeaderOffset >= U32_MAX) {
          view.setBigUint64(p, BigInt(entry.localHeaderOffset), true);
        }
      }

      await this.writeAt(this.cursor, cd);
      this.cursor += cd.byteLength;
    }

    const cdSize = this.cursor - cdStartOffset;
    const needsZip64Eocd =
      this.entries.length >= U16_MAX || cdSize >= U32_MAX || cdStartOffset >= U32_MAX;

    if (needsZip64Eocd) {
      const zip64EocdOffset = this.cursor;
      const z64 = new Uint8Array(56);
      const zv = new DataView(z64.buffer);
      zv.setUint32(0, 0x06064b50, true);
      zv.setBigUint64(4, 44n, true);
      zv.setUint16(12, 45, true);
      zv.setUint16(14, 45, true);
      zv.setUint32(16, 0, true);
      zv.setUint32(20, 0, true);
      zv.setBigUint64(24, BigInt(this.entries.length), true);
      zv.setBigUint64(32, BigInt(this.entries.length), true);
      zv.setBigUint64(40, BigInt(cdSize), true);
      zv.setBigUint64(48, BigInt(cdStartOffset), true);
      await this.writeAt(this.cursor, z64);
      this.cursor += z64.byteLength;

      const loc = new Uint8Array(20);
      const lv = new DataView(loc.buffer);
      lv.setUint32(0, 0x07064b50, true);
      lv.setUint32(4, 0, true);
      lv.setBigUint64(8, BigInt(zip64EocdOffset), true);
      lv.setUint32(16, 1, true);
      await this.writeAt(this.cursor, loc);
      this.cursor += loc.byteLength;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, this.entries.length >= U16_MAX ? U16_MAX : this.entries.length, true);
    ev.setUint16(10, this.entries.length >= U16_MAX ? U16_MAX : this.entries.length, true);
    ev.setUint32(12, cdSize >= U32_MAX ? U32_MAX : cdSize >>> 0, true);
    ev.setUint32(16, cdStartOffset >= U32_MAX ? U32_MAX : cdStartOffset >>> 0, true);
    ev.setUint16(20, 0, true);

    await this.writeAt(this.cursor, eocd);
    this.cursor += eocd.byteLength;
    return this.cursor;
  }
}
