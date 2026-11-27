/**
 * Lenient workspace reads.
 *
 * The strict workspace helpers (`readWorkspaceText`) refuse any file above
 * {@link MAX_WORKSPACE_FILE_BYTES} (1 MiB) with an exception. Every consumer of
 * a hand-edited oversize file then fails its whole operation: one 1.05 MiB
 * MEMORY.md made `memory_search`, static injection and `memory_read` throw
 * forever (A6). The lenient layer never throws because of SIZE: it reads a
 * bounded head+tail (injection) or a streaming line window (read) and reports
 * the truncation to the caller, which decides whether to skip, mark truncation
 * or degrade. Non-size I/O failures (a directory where a file is expected, a
 * permission error) still throw: they are configuration errors, not "the file
 * is a bit too big", and the callers already have a degradation path for them.
 */
import { closeSync, lstatSync, openSync, readSync } from "node:fs";

import { resolveWorkspacePath } from "./paths.js";
import { assertWorkspaceRel, MAX_WORKSPACE_FILE_BYTES } from "./workspace.js";

/** Hard byte cap for the streaming line window. A file larger than this is
 *  served as a bounded prefix (truncated=true) instead of scanning forever:
 *  reading is bounded by the caller's token budget anyway, and the scan must
 *  never grow with an arbitrarily large hand-edited file. */
export const LENIENT_SCAN_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
/** Head/tail byte split when a whole-file lenient read must be bounded. The
 *  injected summary keeps its newest sections at the tail, so a head-only cap
 *  would silently drop the most relevant half. */
export const LENIENT_HEAD_BYTES = 64 * 1024;
export const LENIENT_TAIL_BYTES = 32 * 1024;
/** Marker between the kept head and tail of an oversize whole-file read. */
export const LENIENT_TRUNCATION_MARKER = "\n…[file truncated: middle omitted]…\n";

export interface LenientFileStat {
  exists: boolean;
  isFile: boolean;
  bytes: number;
  /** Size exceeds the strict workspace limit: strict readers would throw. */
  oversize: boolean;
}

/** Size probe that never throws for a missing file. Search uses it to skip an
 *  oversize entry before attempting a strict read. */
export function lenientFileStat(root: string, rel: string): LenientFileStat {
  const safe = assertWorkspaceRel(rel);
  const path = resolveWorkspacePath(root, safe);
  let meta: ReturnType<typeof lstatSync>;
  try {
    meta = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, isFile: false, bytes: 0, oversize: false };
    }
    throw err;
  }
  const bytes = meta.size;
  return {
    exists: true,
    isFile: meta.isFile(),
    bytes,
    oversize: meta.isFile() && bytes > MAX_WORKSPACE_FILE_BYTES,
  };
}

export interface LenientTextRead {
  text: string;
  /** File size in bytes (0 when missing). */
  bytes: number;
  /** Content is a bounded head+tail rather than the whole file. */
  truncated: boolean;
  missing: boolean;
  oversize: boolean;
}

/** Read exactly `bytes` from `position` (or until EOF) into one buffer. */
function readRange(fd: number, bytes: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(Math.max(1, bytes));
  let total = 0;
  while (total < bytes) {
    const read = readSync(fd, buffer, total, bytes - total, position + total);
    if (read === 0) break;
    total += read;
  }
  return buffer.subarray(0, total);
}

/** Advance a buffer offset past UTF-8 continuation bytes so a tail slice never
 *  starts in the middle of a multi-byte character. */
function alignUtf8Start(buffer: Buffer): number {
  let offset = 0;
  while (offset < buffer.length && ((buffer[offset] ?? 0) & 0xc0) === 0x80) offset += 1;
  return offset;
}

function decodeWhole(buffer: Buffer): string {
  return new TextDecoder("utf-8").decode(buffer);
}

/**
 * Read one workspace file leniently.
 *
 * Files at or below `fullBytes` (default: the strict 1 MiB limit) are returned
 * whole. A bigger file is served as a bounded head+tail with an explicit
 * marker and `truncated: true`; callers that only inject a small budget keep
 * their head and their newest tail instead of failing the step. A missing file
 * reads as an empty, non-truncated value (same contract as
 * `readWorkspaceText`); a directory or unreadable path still throws.
 */
export function readLenientText(
  root: string,
  rel: string,
  options: { fullBytes?: number; headBytes?: number; tailBytes?: number } = {},
): LenientTextRead {
  const stat = lenientFileStat(root, rel);
  if (!stat.exists) {
    return { text: "", bytes: 0, truncated: false, missing: true, oversize: false };
  }
  if (!stat.isFile) {
    throw new Error(`memory path is not a file: ${JSON.stringify(rel)}`);
  }
  const fullBytes = options.fullBytes ?? MAX_WORKSPACE_FILE_BYTES;
  const path = resolveWorkspacePath(root, assertWorkspaceRel(rel));
  const fd = openSync(path, "r");
  try {
    if (stat.bytes <= fullBytes) {
      return {
        text: decodeWhole(readRange(fd, stat.bytes, 0)),
        bytes: stat.bytes,
        truncated: false,
        missing: false,
        oversize: stat.oversize,
      };
    }
    const headBytes = Math.max(1, Math.min(options.headBytes ?? LENIENT_HEAD_BYTES, stat.bytes));
    const tailBytes = Math.max(0, Math.min(options.tailBytes ?? LENIENT_TAIL_BYTES, stat.bytes - headBytes));
    const head = decodeWhole(readRange(fd, headBytes, 0));
    const tailBuffer = tailBytes > 0 ? readRange(fd, tailBytes, stat.bytes - tailBytes) : Buffer.alloc(0);
    const tail = decodeWhole(tailBuffer.subarray(alignUtf8Start(tailBuffer)));
    return {
      text: `${head}${LENIENT_TRUNCATION_MARKER}${tail}`,
      bytes: stat.bytes,
      truncated: true,
      missing: false,
      oversize: true,
    };
  } finally {
    closeSync(fd);
  }
}

export interface LenientLineWindow {
  /** Requested lines, starting at `startLine` (1-based). */
  lines: string[];
  /** Total line count of the scanned prefix (split on "\n", like
   *  `readFileSync(...).split("\n")` — a trailing newline yields a final
   *  empty line). */
  totalLines: number;
  /** Lines beyond the returned window exist (or the scan byte cap was hit). */
  truncated: boolean;
  missing: boolean;
  oversize: boolean;
  /** Scan stopped at {@link LENIENT_SCAN_BYTES} before EOF. */
  scanCapped: boolean;
}

/**
 * Stream a bounded 1-based line window out of a workspace file.
 *
 * The whole file is never materialised: chunks are decoded, split on "\n" and
 * only the requested window is retained. Scanning stops after the window is
 * complete (plus an EOF check) or at {@link LENIENT_SCAN_BYTES}, so a
 * multi-megabyte hand-edited file is served in bounded time/memory instead of
 * wedging the read face. Line numbering matches the small-file path exactly.
 */
export function readLenientLineWindow(
  root: string,
  rel: string,
  options: { startLine: number; maxLines?: number; scanLimitBytes?: number },
): LenientLineWindow {
  const stat = lenientFileStat(root, rel);
  if (!stat.exists) {
    return { lines: [], totalLines: 0, truncated: false, missing: true, oversize: false, scanCapped: false };
  }
  if (!stat.isFile) {
    throw new Error(`memory path is not a file: ${JSON.stringify(rel)}`);
  }
  const startLine = Math.max(1, Math.floor(options.startLine));
  const maxLines = options.maxLines === undefined ? undefined : Math.max(1, Math.floor(options.maxLines));
  const scanLimit = options.scanLimitBytes ?? LENIENT_SCAN_BYTES;
  const lines: string[] = [];
  let lineNumber = 1;
  let totalLines = 0;
  let pending = "";
  let scanned = 0;
  let scanCapped = false;
  let lastByte = -1;
  const retain = (line: string): void => {
    totalLines += 1;
    if (lineNumber >= startLine && (maxLines === undefined || lines.length < maxLines)) {
      lines.push(line);
    }
    lineNumber += 1;
  };
  const path = resolveWorkspacePath(root, assertWorkspaceRel(rel));
  const fd = openSync(path, "r");
  const decoder = new TextDecoder("utf-8");
  try {
    while (true) {
      const remaining = scanLimit - scanned;
      if (remaining <= 0) {
        scanCapped = true;
        break;
      }
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
      const read = readSync(fd, buffer, 0, buffer.length, scanned);
      if (read === 0) break;
      lastByte = buffer[read - 1] ?? -1;
      scanned += read;
      const text = pending + decoder.decode(buffer.subarray(0, read), { stream: true });
      const parts = text.split("\n");
      pending = parts.pop() ?? "";
      for (const part of parts) retain(part);
    }
    // Flush the decoder's trailing incomplete bytes and the final partial line.
    pending += decoder.decode();
    if (pending !== "") {
      retain(pending);
    } else if (lastByte === 0x0a) {
      // A file ending in "\n" splits to one final empty line in memory.
      retain("");
    } else if (scanned === 0 && stat.bytes === 0) {
      // An empty file splits to [""], i.e. one (empty) line.
      retain("");
    }
  } finally {
    closeSync(fd);
  }
  const lastReturned = startLine + lines.length - 1;
  const truncated = scanCapped || totalLines > lastReturned;
  return { lines, totalLines, truncated, missing: false, oversize: stat.oversize, scanCapped };
}
