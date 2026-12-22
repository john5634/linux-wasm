// Zero-dependency POSIX ustar TAR + ZIP/JAR encoder/decoder for fast single-roundtrip
// batch file transfer between browser V8/WasmGC and the unkernel Linux 7.3.8 guest filesystem.

const enc = new TextEncoder();
const dec = new TextDecoder();

// --- CRC-32 table (IEEE 802.3) ---
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// --- TAR Decoder (handles POSIX ustar + GNU LongName 'L' + PAX 'x' path) ---
export function untar(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const files = new Map(); // relPath -> Uint8Array
  let off = 0;
  let nextLongName = null;

  function readStr(start, len) {
    let end = start;
    const limit = Math.min(start + len, bytes.length);
    while (end < limit && bytes[end] !== 0) end++;
    return dec.decode(bytes.subarray(start, end));
  }

  function readOctal(start, len) {
    const s = readStr(start, len).trim();
    if (!s) return 0;
    return parseInt(s, 8) || 0;
  }

  while (off + 512 <= bytes.length) {
    // Check all-zero EOF block
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (bytes[off + i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    let name = readStr(off, 100);
    const size = readOctal(off + 124, 12);
    const typeflag = bytes[off + 156];
    const magic = readStr(off + 257, 6);
    const prefix = magic.startsWith('ustar') ? readStr(off + 345, 155) : '';
    if (prefix) name = `${prefix}/${name}`;
    if (nextLongName !== null) {
      name = nextLongName;
      nextLongName = null;
    }

    off += 512;
    const data = bytes.subarray(off, Math.min(off + size, bytes.length));
    off += Math.ceil(size / 512) * 512;

    if (typeflag === 76 /* 'L' GNU LongName */) {
      nextLongName = dec.decode(data).replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 120 /* 'x' PAX extended header */) {
      const pax = dec.decode(data);
      const m = pax.match(/\d+ path=([^\n]+)\n/);
      if (m) nextLongName = m[1];
      continue;
    }
    if (typeflag === 0 || typeflag === 48 /* '0' regular file */) {
      const clean = name.replace(/^\.\//, '').replace(/^\/+/, '');
      if (clean) files.set(clean, data.slice());
    }
  }
  return files;
}

// --- TAR Encoder (POSIX ustar, supports >100 char paths via ustar prefix or GNU 'L') ---
function makeTarHeader(name, size, mode = 0o644, typeChar = '0') {
  const hdr = new Uint8Array(512);
  let namePart = name;
  let prefixPart = '';
  const nameBytes = enc.encode(name);
  if (nameBytes.length > 100) {
    const slash = name.lastIndexOf('/', 155);
    if (slash > 0 && enc.encode(name.slice(slash + 1)).length <= 100 && enc.encode(name.slice(0, slash)).length <= 155) {
      prefixPart = name.slice(0, slash);
      namePart = name.slice(slash + 1);
    }
  }
  hdr.set(enc.encode(namePart).subarray(0, 100), 0);
  hdr.set(enc.encode(mode.toString(8).padStart(7, '0') + '\0'), 100);
  hdr.set(enc.encode('0000000\0'), 108); // uid
  hdr.set(enc.encode('0000000\0'), 116); // gid
  hdr.set(enc.encode(size.toString(8).padStart(11, '0') + '\0'), 124);
  hdr.set(enc.encode(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0'), 136);
  // checksum placeholder: 8 spaces
  for (let i = 148; i < 156; i++) hdr[i] = 32;
  hdr[156] = typeChar.charCodeAt(0);
  hdr.set(enc.encode('ustar\0'), 257);
  hdr.set(enc.encode('00'), 263);
  if (prefixPart) hdr.set(enc.encode(prefixPart).subarray(0, 155), 345);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.set(enc.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
  return hdr;
}

export function createTar(entries) {
  // entries: Iterable<[relPath, Uint8Array | string]>
  const chunks = [];
  let total = 0;
  for (const [rawName, rawVal] of entries) {
    const name = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    const data = typeof rawVal === 'string' ? enc.encode(rawVal) : rawVal;
    const nameBytes = enc.encode(name);
    if (nameBytes.length > 100) {
      // Check if prefix split works; if not, emit GNU 'L' longname block
      const slash = name.lastIndexOf('/', 155);
      const canSplit = slash > 0 && enc.encode(name.slice(slash + 1)).length <= 100 && enc.encode(name.slice(0, slash)).length <= 155;
      if (!canSplit) {
        const longBytes = enc.encode(name + '\0');
        const lHdr = makeTarHeader('././@LongLink', longBytes.length, 0o644, 'L');
        const lPad = (512 - (longBytes.length % 512)) % 512;
        chunks.push(lHdr, longBytes);
        if (lPad) chunks.push(new Uint8Array(lPad));
        total += 512 + longBytes.length + lPad;
      }
    }
    const hdr = makeTarHeader(name, data.length, 0o644, '0');
    const pad = (512 - (data.length % 512)) % 512;
    chunks.push(hdr, data);
    if (pad) chunks.push(new Uint8Array(pad));
    total += 512 + data.length + pad;
  }
  // 2x 512-byte EOF zero blocks
  chunks.push(new Uint8Array(1024));
  total += 1024;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

// --- Pure JS ZIP / JAR Writer (STORE method 0: zero-latency, 100% valid JVM JAR!) ---
export function createJar(entries) {
  // entries: Array<[path, Uint8Array | string]>
  // Ensure META-INF/MANIFEST.MF comes first if present (Java JarInputStream convention)
  const sorted = [...entries].sort(([a], [b]) => {
    if (a === 'META-INF/MANIFEST.MF') return -1;
    if (b === 'META-INF/MANIFEST.MF') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);

  for (const [rawPath, rawVal] of sorted) {
    const name = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBytes = enc.encode(name);
    const data = typeof rawVal === 'string' ? enc.encode(rawVal) : rawVal;
    const crc = crc32(data);

    // Local file header (30 + nameBytes.length)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, data);

    // Central directory header (46 + nameBytes.length)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);

    offset += lfh.length + data.length;
  }

  let cdSize = 0;
  for (const c of centralParts) cdSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

// Fast Uint8Array <-> base64 helpers (works in both Browser and Node without stack overflow)
export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined' && Buffer.from) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  if (typeof Buffer !== 'undefined' && Buffer.from) {
    const b = Buffer.from(b64, 'base64');
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// --- Pure JS ZIP / JAR Reader (uses native browser DecompressionStream('deflate-raw') or Node zlib) ---
let _nodeZlib = null;
async function inflateRaw(compressed) {
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compressed);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }
  if (!_nodeZlib) _nodeZlib = await import('node:zlib');
  const buf = _nodeZlib.inflateRawSync(compressed);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Unpacks entries from a ZIP/JAR Uint8Array matching `filter(name)` (default: all non-dir files).
 * Returns Map<string, Uint8Array>. Uses Central Directory so Data Descriptors work reliably.
 */
export async function unzipEntries(zipBuf, filter = () => true) {
  const bytes = zipBuf instanceof Uint8Array ? zipBuf : new Uint8Array(zipBuf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find End of Central Directory (0x06054b50) scanning backwards
  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP/JAR: EOCD not found');

  const cdCount = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const result = new Map();
  let off = cdOffset;
  const pending = [];

  for (let i = 0; i < cdCount && off + 46 <= bytes.length; i++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = dec.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || !filter(name)) continue;
    if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const compData = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      result.set(name, compData.slice());
    } else if (method === 8) {
      pending.push([name, compData]);
    }
  }

  // Inflate deflated entries in parallel batches (super fast in browser/Node!)
  if (pending.length) {
    if (typeof process !== 'undefined' && process.versions?.node) {
      if (!_nodeZlib) _nodeZlib = await import('node:zlib');
      for (const [name, compData] of pending) {
        const b = _nodeZlib.inflateRawSync(compData);
        result.set(name, new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
      }
    } else {
      const BATCH = 64;
      for (let i = 0; i < pending.length; i += BATCH) {
        const slice = pending.slice(i, i + BATCH);
        const inflated = await Promise.all(slice.map(([, c]) => inflateRaw(c)));
        for (let j = 0; j < slice.length; j++) result.set(slice[j][0], inflated[j]);
      }
    }
  }
  return result;
}
