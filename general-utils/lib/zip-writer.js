/* --------------------------------------------------------------
   zip-writer.js -- minimal streaming ZIP writer (no dependencies)

   Writes a plain PKZIP archive entry by entry straight to disk:
     local file header + deflated data   (per entry, written at once)
     central directory + end record      (on finish)
   Method 8 (deflate), UTF-8 name flag (bit 11), sizes known up front
   so no data descriptors are needed. Only the central directory
   records (a few dozen bytes per entry) are held in memory.

   No ZIP64: an archive whose offsets or sizes would pass 4 GiB, or
   that holds more than 65535 entries, is refused with a clear error
   instead of being written half-valid.
   -------------------------------------------------------------- */

'use strict';

const fsp = require('fs/promises');
const zlib = require('zlib');
const { promisify } = require('util');

const deflateRaw = promisify(zlib.deflateRaw);

const MAX_U32 = 0xFFFFFFFF;
const MAX_ENTRIES = 0xFFFF;
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;
const VERSION = 20; // 2.0: deflate, folders

let crcTable = null;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// MS-DOS date/time (local time, 2-second resolution, 1980..2107).
function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: time & 0xFFFF, date: day & 0xFFFF };
}

class ZipWriter {
  constructor(filePath) {
    this.filePath = filePath;
    this.handle = null;
    this.offset = 0;
    this.entries = [];
    this.names = new Set();
    this.finished = false;
  }

  async open() {
    this.handle = await fsp.open(this.filePath, 'w');
    return this;
  }

  async writeRaw(buf) {
    let pos = 0;
    while (pos < buf.length) {
      const { bytesWritten } = await this.handle.write(buf, pos, buf.length - pos, this.offset + pos);
      pos += bytesWritten;
    }
    this.offset += buf.length;
  }

  /**
   * Add one file. `data` is a Buffer or a string (written as UTF-8).
   * Returns { name, size, compressedSize }.
   */
  async addFile(name, data, mtime) {
    if (!this.handle || this.finished) throw new Error('ZIP writer is not open.');
    const entryName = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!entryName) throw new Error('ZIP entry needs a name.');
    if (this.names.has(entryName)) throw new Error('Duplicate ZIP entry name: ' + entryName);
    if (this.entries.length >= MAX_ENTRIES) {
      throw new Error('ZIP would hold more than ' + MAX_ENTRIES + ' entries (ZIP64 is not supported).');
    }

    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data == null ? '' : data), 'utf8');
    if (raw.length >= MAX_U32) {
      throw new Error('"' + entryName + '" is larger than 4 GiB (ZIP64 is not supported).');
    }
    const packed = await deflateRaw(raw, { level: 6 });
    const nameBuf = Buffer.from(entryName, 'utf8');
    const headerOffset = this.offset;
    if (headerOffset + 30 + nameBuf.length + packed.length >= MAX_U32) {
      throw new Error('ZIP would pass 4 GiB at "' + entryName + '" (ZIP64 is not supported). Export fewer sessions or lower the truncate limit.');
    }

    const crc = crc32(raw);
    const { time, date } = dosDateTime(mtime);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(METHOD_DEFLATE, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);

    await this.writeRaw(Buffer.concat([header, nameBuf]));
    await this.writeRaw(packed);

    this.names.add(entryName);
    this.entries.push({ nameBuf, crc, time, date, size: raw.length, compressedSize: packed.length, headerOffset });
    return { name: entryName, size: raw.length, compressedSize: packed.length };
  }

  async finish() {
    if (!this.handle || this.finished) throw new Error('ZIP writer is not open.');
    const cdStart = this.offset;
    const parts = [];
    let cdSize = 0;
    for (const e of this.entries) {
      const rec = Buffer.alloc(46);
      rec.writeUInt32LE(0x02014b50, 0);
      rec.writeUInt16LE(VERSION, 4);       // made by: MS-DOS / FAT, 2.0
      rec.writeUInt16LE(VERSION, 6);       // needed to extract
      rec.writeUInt16LE(FLAG_UTF8, 8);
      rec.writeUInt16LE(METHOD_DEFLATE, 10);
      rec.writeUInt16LE(e.time, 12);
      rec.writeUInt16LE(e.date, 14);
      rec.writeUInt32LE(e.crc, 16);
      rec.writeUInt32LE(e.compressedSize, 20);
      rec.writeUInt32LE(e.size, 24);
      rec.writeUInt16LE(e.nameBuf.length, 28);
      rec.writeUInt16LE(0, 30);            // extra
      rec.writeUInt16LE(0, 32);            // comment
      rec.writeUInt16LE(0, 34);            // disk start
      rec.writeUInt16LE(0, 36);            // internal attrs
      rec.writeUInt32LE(0x20, 38);         // external attrs: FILE_ATTRIBUTE_ARCHIVE
      rec.writeUInt32LE(e.headerOffset, 42);
      parts.push(rec, e.nameBuf);
      cdSize += rec.length + e.nameBuf.length;
    }
    if (cdStart + cdSize + 22 >= MAX_U32) {
      throw new Error('ZIP central directory would pass 4 GiB (ZIP64 is not supported).');
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdStart, 16);
    end.writeUInt16LE(0, 20);
    parts.push(end);

    await this.writeRaw(Buffer.concat(parts));
    await this.handle.close();
    this.handle = null;
    this.finished = true;
    return { entries: this.entries.length, bytes: this.offset };
  }

  // Close without finishing (the caller deletes the partial file).
  async abort() {
    if (this.handle) {
      try { await this.handle.close(); } catch (_) {}
      this.handle = null;
    }
  }
}

module.exports = { ZipWriter, crc32 };
