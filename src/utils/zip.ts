// Minimal dependency-free ZIP reader for the /upload command and the
// dashboard upload endpoint. Handles stored (0) and deflate (8) entries —
// the two methods every real archive and every OS "compress" feature emits.
//
// Safety: rejects absolute paths and `..` traversal (zip-slip), caps the
// total uncompressed size and entry count (zip-bomb), and refuses entries
// that resolve outside the destination directory.

import { inflateRawSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export const MAX_TOTAL_UNCOMPRESSED = 1024 * 1024 * 1024; // 1 GiB
export const MAX_ENTRY_UNCOMPRESSED = 512 * 1024 * 1024; // 512 MiB
export const MAX_ENTRIES = 20_000;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function u16(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function u32(buf: Uint8Array, off: number): number {
  return (buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16) | (buf[off + 3]! << 24)) >>> 0;
}

export function isZipFile(data: Uint8Array): boolean {
  // Local file header "PK\x03\x04" or a bare EOCD (empty archive) "PK\x05\x06".
  if (data.length < 4) return false;
  const sig = u32(data, 0);
  return sig === LFH_SIG || sig === EOCD_SIG;
}

/** Reject absolute paths, drive letters, UNC prefixes and `..` segments. */
export function safeEntryName(name: string): string | undefined {
  const normalized = name.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized.endsWith("/")) return undefined;
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith("/") || normalized.startsWith("../")) {
    return undefined;
  }
  for (const part of normalized.split("/")) {
    if (part === ".." || part === "") return undefined;
  }
  return normalized;
}

export interface ZipEntry {
  name: string;
  size: number;
}

export interface ExtractResult {
  files: ZipEntry[];
  skipped: string[];
  totalBytes: number;
}

/** Parse the central directory; returns per-entry metadata (no data read). */
export function listZipEntries(data: Uint8Array): ZipEntry[] {
  // Locate the End Of Central Directory record (scan the last 64 KiB + 22).
  let eocd = -1;
  const minStart = Math.max(0, data.length - 65_579);
  for (let i = data.length - 22; i >= minStart; i--) {
    if (u32(data, i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("not a readable zip archive (no end-of-central-directory)");
  const count = u16(data, eocd + 10);
  let offset = u32(data, eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.length || u32(data, offset) !== CD_SIG) break;
    const nameLen = u16(data, offset + 28);
    const extraLen = u16(data, offset + 30);
    const commentLen = u16(data, offset + 32);
    const name = new TextDecoder().decode(data.subarray(offset + 46, offset + 46 + nameLen));
    entries.push({ name, size: u32(data, offset + 24) });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Extract a zip buffer into destDir. Returns the extracted files.
 * Unreadable/unsafe entries are reported in `skipped`, never fatal.
 */
export async function extractZip(data: Uint8Array, destDir: string): Promise<ExtractResult> {
  let eocd = -1;
  const minStart = Math.max(0, data.length - 65_579);
  for (let i = data.length - 22; i >= minStart; i--) {
    if (u32(data, i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("not a readable zip archive (no end-of-central-directory)");
  const count = u16(data, eocd + 10);
  let offset = u32(data, eocd + 16);
  const dest = resolve(destDir);
  const result: ExtractResult = { files: [], skipped: [], totalBytes: 0 };
  const decoder = new TextDecoder();

  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.length || u32(data, offset) !== CD_SIG) break;
    const method = u16(data, offset + 10);
    const compressedSize = u32(data, offset + 20);
    const nameLen = u16(data, offset + 28);
    const extraLen = u16(data, offset + 30);
    const commentLen = u16(data, offset + 32);
    const lfhOffset = u32(data, offset + 42);
    const rawName = data.subarray(offset + 46, offset + 46 + nameLen);
    const name = decoder.decode(rawName);
    offset += 46 + nameLen + extraLen + commentLen;

    if (result.files.length + result.skipped.length >= MAX_ENTRIES) {
      result.skipped.push(`${name} (entry limit reached)`);
      continue;
    }
    const safe = safeEntryName(name);
    if (safe === undefined) {
      result.skipped.push(`${name} (unsafe path)`);
      continue;
    }
    if (result.totalBytes + compressedSize > MAX_TOTAL_UNCOMPRESSED) {
      result.skipped.push(`${name} (size limit reached)`);
      continue;
    }

    // Local header: variable name/extra lengths differ from the central copy.
    if (lfhOffset + 30 > data.length || u32(data, lfhOffset) !== LFH_SIG) {
      result.skipped.push(`${name} (bad local header)`);
      continue;
    }
    const lfhNameLen = u16(data, lfhOffset + 26);
    const lfhExtraLen = u16(data, lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > data.length) {
      result.skipped.push(`${name} (truncated)`);
      continue;
    }

    try {
      const chunk = data.subarray(dataStart, dataEnd);
      let out: Buffer;
      if (method === 0) {
        out = Buffer.from(chunk);
      } else if (method === 8) {
        out = inflateRawSync(chunk);
        if (out.length > MAX_ENTRY_UNCOMPRESSED) throw new Error("entry too large");
      } else {
        result.skipped.push(`${name} (unsupported compression method ${method})`);
        continue;
      }
      if (result.totalBytes + out.length > MAX_TOTAL_UNCOMPRESSED) {
        result.skipped.push(`${name} (size limit reached)`);
        continue;
      }
      const target = resolve(dest, safe);
      if (target !== dest && !target.startsWith(dest + sep)) {
        result.skipped.push(`${name} (escapes destination)`);
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, out);
      result.files.push({ name: safe, size: out.length });
      result.totalBytes += out.length;
    } catch (error) {
      result.skipped.push(`${name} (${(error as Error).message})`);
    }
  }
  return result;
}
