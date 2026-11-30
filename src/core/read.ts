import { lstatSync, readdirSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join, relative } from "node:path";

import { auditRecoveryDegrade } from "./generation.js";
import { isReadFaceRecoveryPending } from "./inject.js";
import { readLenientLineWindow } from "./lenient.js";
import { memoryWorkspace } from "./paths.js";
import { redactSecrets, sanitizeForInjection } from "./sanitize.js";
import { registerMemoryUsage, resolveMemoryUsage, usageRefsOfPlan } from "./search.js";
import { MAX_WORKSPACE_FILE_BYTES } from "./workspace.js";
import { estimateTokens } from "./budget.js";

// Codex ext/memories local backend constants: 2000 list entries and 20_000
// default read tokens (ext/memories/src/lib.rs).
const MAX_LIST_RESULTS = 2_000;
const DEFAULT_READ_MAX_TOKENS = 20_000;
/** Safe placeholder returned instead of file content while a crash-interrupted
 * generation is being recovered: a half-applied file must never reach the
 * model (read-face degradation, review P1-1). */
const RECOVERY_PENDING_READ = "(memcurio memory is temporarily unavailable: crash recovery is pending)";

export interface MemoryListEntry {
  path: string;
  type: "file" | "directory";
}

export interface MemoryListResult {
  path: string;
  entries: MemoryListEntry[];
  nextCursor?: string;
  truncated: boolean;
  /** Crash recovery is pending: the listing is still served (names are not
   *  memory content), but the caller must not treat it as a healthy store
   *  (review R2-P3). */
  degraded?: boolean;
}

export interface MemoryReadResult {
  path: string;
  startLineNumber: number;
  content: string;
  truncated: boolean;
  /** First line not fully returned; pass it back as `lineOffset` to continue.
   *  Equal to `startLineNumber` only when the first returned line alone exceeds
   *  `maxTokens` (retry with a larger cap). */
  nextLineOffset?: number;
  /** The content was WITHHELD by the injection scan: `content` is a
   *  placeholder, never real memory. Callers that count reuse (usage)
   *  telemetry must not count this read. */
  blocked?: boolean;
  /** Crash recovery is pending and `content` is a degradation placeholder, not
   *  file content. Usage telemetry must not count this read either. */
  degraded?: boolean;
  /** The file is larger than the lenient scan budget (8 MiB) and the requested
   *  window starts past the scanned prefix: `content` is empty and
   *  `truncated` is true. This is NOT "line offset exceeds file length" — the
   *  line may exist beyond the scan window — so callers can distinguish a
   *  genuinely short file from a bounded scan. */
  scanCapped?: boolean;
}

/** Resolve a workspace-relative memory path the codex way: no parent/root
 *  components, no hidden (dot-prefixed) components, and no symlinks anywhere
 *  in the resolved chain. Throws a descriptive error on violation. */
function resolveStrictPath(root: string, rel: string): string {
  if (rel === "") {
    return memoryWorkspace(root);
  }
  if (rel.startsWith("/") || rel.includes("\\")) {
    throw new Error(`invalid memory path: ${JSON.stringify(rel)}`);
  }
  const segments = rel.split("/").filter(Boolean);
  if (!segments.length || segments.some((s) => s === "..")) {
    throw new Error(`invalid memory path: ${JSON.stringify(rel)}`);
  }
  let current = memoryWorkspace(root);
  for (const segment of segments) {
    if (segment.startsWith(".")) {
      throw new Error(`memory path not found: ${JSON.stringify(rel)}`);
    }
    const candidate = join(current, segment);
    let meta: ReturnType<typeof lstatSync>;
    try {
      meta = lstatSync(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`memory path not found: ${JSON.stringify(rel)}`);
      }
      throw err;
    }
    if (meta.isSymbolicLink()) {
      throw new Error(`memory path must not be a symlink: ${JSON.stringify(rel)}`);
    }
    current = candidate;
  }
  return current;
}

function displayRel(root: string, path: string): string {
  return relative(memoryWorkspace(root), path);
}

/** List memory workspace entries under an optional path (codex
 *  memories/list semantics): directories and files, hidden entries and
 *  symlinks skipped, lexically sorted, cursor-paginated. A file path lists
 *  just that file. */
export async function listMemory(
  root: string,
  opts: { path?: string; maxResults?: number; cursor?: string } = {},
): Promise<MemoryListResult> {
  const maxResults = Math.min(opts.maxResults ?? MAX_LIST_RESULTS, MAX_LIST_RESULTS);
  const rel = opts.path ?? "";
  // R2-P3: the read face degrades on a pending recovery, list did not even look
  // at the marker. Keep serving names (no half-applied CONTENT leaks through a
  // directory listing) but flag it and audit the degradation once per face.
  // C7 P2-3: the verdict is the shared read-face predicate (marker OR durable
  // manifest/conflict scan), so a manifest-only crash window is flagged here
  // exactly like injection/search/read/context.
  const degraded = isReadFaceRecoveryPending(root);
  if (degraded) auditRecoveryDegrade(root, "list");
  const resolved = resolveStrictPath(root, rel);
  const meta = lstatSync(resolved);

  let entries: MemoryListEntry[];
  if (meta.isFile()) {
    entries = [{ path: displayRel(root, resolved), type: "file" }];
  } else if (meta.isDirectory()) {
    let dirents: Dirent[];
    try {
      dirents = readdirSync(resolved, { withFileTypes: true });
    } catch {
      dirents = [];
    }
    entries = dirents
      .filter((e) => !e.name.startsWith("."))
      .filter((e) => !e.isSymbolicLink())
      .filter((e) => e.isFile() || e.isDirectory())
      .map((e): MemoryListEntry => {
        const path = join(resolved, e.name);
        return { path: displayRel(root, path), type: e.isDirectory() ? "directory" : "file" };
      })
      // Byte-order sort (codex read_sorted_dir_entries sorts PathBufs, i.e.
      // code-unit order, not locale order).
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } else {
    entries = [];
  }

  const startIndex = opts.cursor === undefined ? 0 : Number.parseInt(opts.cursor, 10);
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    throw new Error(`invalid cursor: ${JSON.stringify(opts.cursor)} (must be a non-negative integer)`);
  }
  if (startIndex > entries.length) {
    throw new Error(`invalid cursor: ${JSON.stringify(opts.cursor)} exceeds result count`);
  }
  const endIndex = Math.min(startIndex + maxResults, entries.length);
  const page = entries.slice(startIndex, endIndex);
  const truncated = endIndex < entries.length;
  return {
    path: rel,
    entries: page,
    nextCursor: truncated ? String(endIndex) : undefined,
    truncated,
    ...(degraded ? { degraded: true } : {}),
  };
}

/** Read a memory file from a 1-based line offset with optional line and token
 *  caps (codex memories/read semantics). Content is re-redacted at read time;
 *  reads of rollout summary files count as usage for the selection window. */
export async function readMemory(
  root: string,
  opts: {
    path: string;
    lineOffset?: number;
    maxLines?: number;
    maxTokens?: number;
    trackUsage?: boolean;
    isPaused?: () => boolean;
  },
): Promise<MemoryReadResult> {
  if (opts.lineOffset === 0) {
    throw new Error("line_offset must be >= 1");
  }
  if (opts.maxLines === 0) {
    throw new Error("max_lines must be >= 1 when provided");
  }
  if (isReadFaceRecoveryPending(root)) {
    auditRecoveryDegrade(root, "read");
    return {
      path: opts.path,
      startLineNumber: Math.max(1, opts.lineOffset ?? 1),
      content: RECOVERY_PENDING_READ,
      truncated: true,
      degraded: true,
    };
  }
  const resolved = resolveStrictPath(root, opts.path);
  const meta = lstatSync(resolved);
  if (!meta.isFile()) {
    throw new Error(`memory path is not a file: ${JSON.stringify(opts.path)}`);
  }
  const start = Math.max(1, opts.lineOffset ?? 1);
  let content: string;
  let truncated: boolean;
  let scanCapped = false;
  if (meta.size > MAX_WORKSPACE_FILE_BYTES) {
    // A6: a hand-edited >1 MiB file must not wedge the read face. Stream a
    // bounded line window out of it (the same line semantics as the small-file
    // path) instead of throwing on every read.
    const window = readLenientLineWindow(root, opts.path, {
      startLine: start,
      ...(opts.maxLines === undefined ? {} : { maxLines: opts.maxLines }),
    });
    scanCapped = window.scanCapped;
    if (!window.scanCapped && window.totalLines > 0 && start > window.totalLines) {
      // The scan reached EOF: the file really is shorter than the offset.
      throw new Error(`line offset ${start} exceeds file length`);
    }
    // A capped scan cannot prove the line does not exist beyond the 8 MiB
    // prefix. Return an empty, explicitly truncated window instead of
    // misreporting the file length (review r16 P2-1).
    content = window.lines.join("\n");
    truncated = window.truncated;
  } else {
    const raw = readFileSync(resolved, "utf-8");
    const lines = raw.split("\n");
    if (start > lines.length) {
      throw new Error(`line offset ${start} exceeds file length`);
    }
    let end = opts.maxLines === undefined ? lines.length : start - 1 + Math.max(1, opts.maxLines);
    end = Math.min(end, lines.length);
    content = lines.slice(start - 1, end).join("\n");
    truncated = end < lines.length;
  }

  const maxTokens = (opts.maxTokens ?? 0) > 0 ? opts.maxTokens ?? 0 : DEFAULT_READ_MAX_TOKENS;
  const contentLines = content.split("\n");
  const fitted: string[] = [];
  let used = 0;
  for (const line of contentLines) {
    const cost = estimateTokens(line);
    if (used + cost > maxTokens) {
      truncated = true;
      break;
    }
    fitted.push(line);
    used += cost;
  }
  content = fitted.join("\n");
  if (fitted.length < contentLines.length) {
    truncated = true;
  }
  let nextLineOffset: number | undefined;
  if (truncated && !scanCapped) {
    // Whole lines consumed so far; a partial first line re-reads the same
    // offset because the remainder of that line was never returned. A
    // scan-capped page has NO continuation: a caller that retried the same
    // offset would loop forever (the scan budget would be hit again).
    nextLineOffset = fitted.length > 0 ? start + fitted.length : start;
  }
  if (fitted.length === 0 && contentLines.length > 0 && maxTokens > 0) {
    // The first line alone exceeds the token budget: keep a token-bounded
    // prefix of it instead of returning nothing.
    const first = contentLines[0] ?? "";
    let part = "";
    let used = 0;
    for (const ch of first) {
      const cost = estimateTokens(ch);
      if (used + cost > maxTokens) {
        break;
      }
      part += ch;
      used += cost;
    }
    content = part;
    truncated = true;
  }

  const rel = opts.path;
  // The read path is the only memory->model output that would otherwise skip
  // the injection gate: search filters per line, injection renders a blocked
  // notice, but a raw read returns whole (possibly hand-edited) file content
  // verbatim. Scan the exact content being returned and block it like the
  // static context does.
  const verdict = sanitizeForInjection(content);
  // Usage counts a genuine memory REUSE: a read whose content the injection
  // scan blocks never reaches the model, so it must not inflate telemetry.
  // UI previews opt out explicitly (trackUsage:false).
  //
  // A4: a MEMORY.md read is real reuse of the Task Group blocks its returned
  // line range falls into, so it counts those blocks' cited rollout summaries;
  // a rollout summary read counts itself; the derived memory_summary.md never
  // counts. Without this mapping MEMORY.md reads were invisible to the
  // selection window and their sources aged out unused.
  if (
    verdict.safe &&
    content !== "" &&
    (rel === "MEMORY.md" || rel.startsWith("rollout_summaries/")) &&
    opts.trackUsage !== false &&
    opts.isPaused?.() !== true
  ) {
    const returnedLines = content.split("\n").length;
    const plan = resolveMemoryUsage(root, [
      { rel, line: start, lineEnd: start + Math.max(0, returnedLines - 1) },
    ]);
    const refs = usageRefsOfPlan(plan);
    if (refs.length > 0) {
      await registerMemoryUsage(root, refs, { isPaused: opts.isPaused });
    }
  }
  if (!verdict.safe) {
    return {
      path: rel,
      startLineNumber: start,
      content: "(memcurio memory read blocked by injection scan)",
      truncated: true,
      blocked: true,
    };
  }
  return {
    path: rel,
    startLineNumber: start,
    content: redactSecrets(content).text,
    truncated,
    ...(nextLineOffset === undefined ? {} : { nextLineOffset }),
    ...(scanCapped ? { scanCapped: true } : {}),
  };
}
