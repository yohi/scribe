import { isSafeBundlePath } from "./bundle.ts";
import { MAX_ZIP_EXPANDED_BYTES } from "./limits.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_FILES = 100;
const MAX_ARCHIVE_BYTES = MAX_ZIP_EXPANDED_BYTES;

interface CentralEntry {
  name: Uint8Array;
  crc: number;
  size: number;
  offset: number;
}

export async function createStoredZip(files: Map<string, Uint8Array>): Promise<Uint8Array> {
  if (files.size === 0 || files.size > MAX_FILES) throw new Error("invalid ZIP entry count");
  const localParts: Uint8Array[] = [];
  const central: CentralEntry[] = [];
  const names = new Set<string>();
  let offset = 0;
  let uncompressedBytes = 0;
  for (const [path, data] of [...files.entries()].sort(([a], [b]) => comparePath(a, b))) {
    if (!isSafeBundlePath(path) || names.has(path)) throw new Error(`unsafe or duplicate ZIP path: ${path}`);
    if (!(data instanceof Uint8Array)) throw new Error("ZIP entries must be byte arrays");
    names.add(path);
    uncompressedBytes += data.byteLength;
    if (uncompressedBytes > MAX_ARCHIVE_BYTES) throw new Error("ZIP exceeds bounded archive size");
    const name = encoder.encode(path);
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.byteLength + data.byteLength);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0x0021, true); // fixed 1980-01-01 DOS date
    view.setUint32(14, crc, true);
    view.setUint32(18, data.byteLength, true);
    view.setUint32(22, data.byteLength, true);
    view.setUint16(26, name.byteLength, true);
    view.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(data, 30 + name.byteLength);
    localParts.push(local);
    central.push({ name, crc, size: data.byteLength, offset });
    offset += local.byteLength;
  }
  const centralParts: Uint8Array[] = [];
  for (const entry of central) {
    const part = new Uint8Array(46 + entry.name.byteLength);
    const view = new DataView(part.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0x0021, true);
    view.setUint32(16, entry.crc, true);
    view.setUint32(20, entry.size, true);
    view.setUint32(24, entry.size, true);
    view.setUint16(28, entry.name.byteLength, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, entry.offset, true);
    part.set(entry.name, 46);
    centralParts.push(part);
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, central.length, true);
  endView.setUint16(10, central.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);
  return concat([...localParts, ...centralParts, end]);
}

export function readStoredZip(zip: Uint8Array): Map<string, Uint8Array> {
  if (!(zip instanceof Uint8Array) || zip.byteLength > MAX_ARCHIVE_BYTES * 2) throw new Error("invalid ZIP size");
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let expandedBytes = 0;
  while (offset + 4 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    if (offset + 30 > zip.byteLength) throw new Error("truncated ZIP local header");
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    if (method !== 0 || (flags & 0x0008) !== 0) throw new Error("unsupported ZIP encoding");
    const expectedCrc = view.getUint32(offset + 14, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const size = view.getUint32(offset + 22, true);
    if (compressedSize !== size) throw new Error("invalid stored ZIP sizes");
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const dataEnd = dataStart + size;
    if (dataEnd > zip.byteLength) throw new Error("truncated ZIP entry");
    const name = decoder.decode(zip.subarray(nameStart, nameStart + nameLength));
    if (!isSafeBundlePath(name) || files.has(name)) throw new Error("unsafe or duplicate ZIP path");
    const data = zip.slice(dataStart, dataEnd);
    if (crc32(data) !== expectedCrc) throw new Error("ZIP CRC mismatch");
    expandedBytes += data.byteLength;
    if (files.size >= MAX_FILES || expandedBytes > MAX_ARCHIVE_BYTES) throw new Error("ZIP expansion exceeds bounds");
    files.set(name, data);
    offset = dataEnd;
  }
  if (files.size === 0 || offset + 4 > zip.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
    throw new Error("invalid ZIP central directory");
  }
  return files;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
