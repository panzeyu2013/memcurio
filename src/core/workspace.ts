import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, unlinkSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join, relative, resolve } from "node:path";

import { adHocNotesDir, baselineDir, memoryWorkspace, resolveWorkspacePath } from "./paths.js";
import { atomicWrite, withFileLock } from "./transaction.js";
import { utf8ByteLength } from "./utf8.js";
import { createHash } from "node:crypto";

export const MEMORY_DOCS = ["MEMORY.md", "memory_summary.md", "raw_memories.md"] as const;
export const MAX_WORKSPACE_FILE_BYTES = 1024 * 1024;
export const MAX_WORKSPACE_FILES = 4_096;
/** Larger bound for operator snapshots/restores of a hand-edited managed
 *  document. The 1 MiB policy limit keeps model-facing readers and writers
 *  bounded; an operator must still be able to snapshot, purge and restore a
 *  file a human made larger, so this cap is deliberately generous but finite. */
export const MAX_SNAPSHOT_FILE_BYTES = 64 * 1024 * 1024;

/** Workspace-relative path sanity: "a/b.md" ok, absolute/.. rejected. */
export function assertWorkspaceRel(rel: string): string {
  if (!rel || typeof rel !== "string") {
    throw new Error(`invalid workspace path: ${JSON.stringify(rel)}`);
  }
  const normalized = rel.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new Error(`invalid workspace path: ${JSON.stringify(rel)}`);
  }
  return normalized;
}

function lockPathFor(root: string, rel: string): string {
  return join(root, "state", "locks", `${createHash("sha1").update(resolve(memoryWorkspace(root), rel)).digest("hex")}.lock`);
}

/** Read a workspace file; missing files read as "". */
export function readWorkspaceText(root: string, rel: string): string {
  return readWorkspaceTextBounded(root, rel, MAX_WORKSPACE_FILE_BYTES);
}

/** Operator snapshot/restore read: same path/ENOENT semantics as
 *  {@link readWorkspaceText}, but a hand-edited file may exceed the 1 MiB
 *  policy limit up to {@link MAX_SNAPSHOT_FILE_BYTES}. Model-facing readers
 *  keep the strict cap. */
export function readWorkspaceTextForSnapshot(root: string, rel: string): string {
  return readWorkspaceTextBounded(root, rel, MAX_SNAPSHOT_FILE_BYTES);
}

function readWorkspaceTextBounded(root: string, rel: string, maxBytes: number): string {
  const safe = assertWorkspaceRel(rel);
  const path = resolveWorkspacePath(root, safe);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    if (fstatSync(fd).size > maxBytes) {
      throw new Error(`workspace file exceeds ${maxBytes} byte limit: ${safe}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) {
        break;
      }
      total += read;
      if (total > maxBytes) {
        throw new Error(`workspace file exceeds ${maxBytes} byte limit: ${safe}`);
      }
      chunks.push(buffer.subarray(0, read));
    }
    return Buffer.concat(chunks, total).toString("utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** True when the path is a regular file with at least one byte. A presence
 *  check must not strict-read an oversized hand edit just to learn it is not
 *  empty. */
export function workspaceFileHasContent(root: string, rel: string): boolean {
  try {
    const stat = lstatSync(resolveWorkspacePath(root, assertWorkspaceRel(rel)));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** Write a workspace file atomically under its lock. Enforces the same size
 *  limit as the read side: writers must not be able to produce a file that
 *  would then throw on every reader (that would wedge the pipeline with no
 *  self-healing path). */
export function writeWorkspaceText(root: string, rel: string, content: string): void {
  writeWorkspaceTextBounded(root, rel, content, MAX_WORKSPACE_FILE_BYTES);
}

/** Operator restore write: a history snapshot of a hand-edited >1 MiB file
 *  must be writable again, bounded by {@link MAX_SNAPSHOT_FILE_BYTES}. */
export function writeWorkspaceTextForSnapshot(root: string, rel: string, content: string): void {
  writeWorkspaceTextBounded(root, rel, content, MAX_SNAPSHOT_FILE_BYTES);
}

function writeWorkspaceTextBounded(root: string, rel: string, content: string, maxBytes: number): void {
  const safe = assertWorkspaceRel(rel);
  if (utf8ByteLength(content) > maxBytes) {
    throw new Error(`workspace file exceeds ${maxBytes} byte limit: ${safe}`);
  }
  const path = resolveWorkspacePath(root, safe);
  withFileLock(lockPathFor(root, safe), () => {
    atomicWrite(path, content);
  });
}

export function deleteWorkspaceText(root: string, rel: string): void {
  const safe = assertWorkspaceRel(rel);
  const path = resolveWorkspacePath(root, safe);
  withFileLock(lockPathFor(root, safe), () => {
    try {
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  });
}

/** True for a dirent that is a regular file, never following a symlink.
 *  Filesystems that report DT_UNKNOWN fall back to lstat; a symlink is always
 *  rejected even when it resolves to a regular file inside the workspace. */
function isRegularFileEntry(path: string, entry: Dirent): boolean {
  if (entry.isFile()) {
    return true;
  }
  if (entry.isDirectory() || entry.isSymbolicLink()) {
    return false;
  }
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Recursively list workspace .md files (skipping .baseline and dot dirs). */
export function listWorkspaceFiles(root: string, sub?: string): string[] {
  const base = sub ? resolveWorkspacePath(root, assertWorkspaceRel(sub)) : memoryWorkspace(root);
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) {
      return;
    }
    let names: Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      if (e.name.startsWith(".")) {
        continue;
      }
      const p = join(dir, e.name);
      // Only regular files are managed inputs: a symlink (even one pointing at
      // another file inside the workspace) or a directory named *.md would
      // otherwise enter every consumer's file list — an escaping link makes
      // search/consolidation throw forever, and a link to a workspace file
      // lets summary writes land on its target.
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.name.endsWith(".md") && isRegularFileEntry(p, e)) {
        out.push(relative(memoryWorkspace(root), p));
        if (out.length > MAX_WORKSPACE_FILES) {
          throw new Error(`workspace contains more than ${MAX_WORKSPACE_FILES} markdown files`);
        }
      }
    }
  };
  walk(base, 0);
  return out.sort();
}

// ---------------------------------------------------------------- diff

export interface DiffHunk {
  kind: "add" | "del";
  text: string;
}

export interface WorkspaceDiff {
  rel: string;
  hunks: DiffHunk[];
  text: string;
}

/** Line-level diff of two texts (unique-line LCS via occurrence maps; a
 *  deterministic approximation good enough for a model-facing change list). */
export function diffTexts(before: string, after: string): DiffHunk[] {
  if (before === after) {
    return [];
  }
  const a = before.split("\n");
  const b = after.split("\n");
  const aCount = new Map<string, number>();
  for (const l of a) {
    aCount.set(l, (aCount.get(l) ?? 0) + 1);
  }
  const common = new Set<string>();
  for (const l of b) {
    if (aCount.get(l)) {
      common.add(l);
    }
  }
  const hunks: DiffHunk[] = [];
  let ai = 0;
  let bi = 0;
  let pendingDel: string[] = [];
  let pendingAdd: string[] = [];
  const flush = (): void => {
    for (const d of pendingDel) {
      hunks.push({ kind: "del", text: d });
    }
    for (const d of pendingAdd) {
      hunks.push({ kind: "add", text: d });
    }
    pendingDel = [];
    pendingAdd = [];
  };
  while (ai < a.length && bi < b.length) {
    if (a[ai] === b[bi]) {
      flush();
      ai += 1;
      bi += 1;
    } else if (common.has(a[ai] ?? "")) {
      pendingAdd.push(b[bi] ?? "");
      bi += 1;
    } else if (common.has(b[bi] ?? "")) {
      pendingDel.push(a[ai] ?? "");
      ai += 1;
    } else {
      pendingDel.push(a[ai] ?? "");
      pendingAdd.push(b[bi] ?? "");
      ai += 1;
      bi += 1;
    }
  }
  while (ai < a.length) {
    pendingDel.push(a[ai] ?? "");
    ai += 1;
  }
  while (bi < b.length) {
    pendingAdd.push(b[bi] ?? "");
    bi += 1;
  }
  flush();
  return hunks;
}

export function diffWorkspace(rel: string, before: string, after: string): WorkspaceDiff {
  const hunks = diffTexts(before, after);
  const text = hunks.map((h) => `${h.kind === "add" ? "+" : "-"} ${h.text}`).join("\n");
  return { rel, hunks, text };
}

// -------------------------------------------------------------- baseline

export function saveBaseline(root: string): void {
  // Codex diffs the whole memory root including skills/: snapshot them too so
  // planConsolidation's diff loop (non-artifact rels read from disk against
  // the baseline) surfaces skills edits automatically. Skills files count
  // toward MAX_WORKSPACE_FILES — acceptable.
  for (const rel of [
    ...MEMORY_DOCS,
    ...listWorkspaceFiles(root, "rollout_summaries"),
    ...listWorkspaceFiles(root, "skills"),
  ]) {
    const content = readWorkspaceText(root, rel);
    const target = resolveWorkspacePath(root, `.baseline/${rel}`);
    // Copy with the same atomic-write discipline (tmp + rename) so a crash
    // never leaves a torn baseline.
    atomicWrite(target, content);
  }
}

export function loadBaseline(root: string, options: { maxBytes?: number } = {}): Record<string, string> {
  const maxBytes = options.maxBytes ?? MAX_WORKSPACE_FILE_BYTES;
  const dir = baselineDir(root);
  const out: Record<string, string> = {};
  const base = resolve(dir);
  let files = 0;
  const walk = (d: string, depth: number): void => {
    if (depth > 4) {
      return;
    }
    let names: Dirent[];
    try {
      names = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.name.endsWith(".md")) {
        files += 1;
        if (files > MAX_WORKSPACE_FILES) {
          throw new Error(`workspace baseline contains more than ${MAX_WORKSPACE_FILES} markdown files`);
        }
        try {
          const rel = relative(base, p);
          // Resolve through the workspace guard before reading: a hand-placed
          // symlink in .baseline must not turn repair/revision checks into an
          // arbitrary external file read.
          out[rel] = readWorkspaceTextBounded(root, `.baseline/${rel}`, maxBytes);
        } catch {
          void 0;
        }
      }
    }
  };
  walk(base, 0);
  return out;
}

/** lstat (never follows a symlink) size probe: true when the lexical path is a
 *  regular file above the strict workspace limit. Used by hasWorkspaceChanges to
 *  avoid throwing on the very file the oversized-repair path must diagnose. */
function workspaceFileExceedsLimit(root: string, rel: string): boolean {
  try {
    const stat = lstatSync(resolveWorkspacePath(root, rel));
    return stat.isFile() && stat.size > MAX_WORKSPACE_FILE_BYTES;
  } catch {
    return false;
  }
}

/** True when any managed doc differs from the last successful baseline.
 *  Covers MEMORY_DOCS plus skills/ (codex diffs the whole memory root); the
 *  skills comparison is only meaningful when the baseline actually covers
 *  skills (saveBaseline snapshots them; the consolidator's generation
 *  protocol intentionally resets the baseline to docs + rollout summaries,
 *  after which skills drift is out of its authority). */
export function hasWorkspaceChanges(root: string): boolean {
  const baseline = loadBaseline(root);
  for (const rel of MEMORY_DOCS) {
    // A managed doc that strict readers refuse (a hand-edited >1MiB file) is by
    // definition different from any baseline snapshot this build could have
    // written. Stat it first: reporting "changed" lets the automatic path reach
    // runConsolidation's actionable oversized-repair error instead of failing in
    // this probe with a generic size exception that is counted as a provider
    // failure (review R1P-5).
    if (workspaceFileExceedsLimit(root, rel)) {
      return true;
    }
    if (readWorkspaceText(root, rel) !== (baseline[rel] ?? "")) {
      return true;
    }
  }
  if (Object.keys(baseline).some((rel) => rel.startsWith("skills/"))) {
    for (const rel of listWorkspaceFiles(root, "skills")) {
      if (readWorkspaceText(root, rel) !== (baseline[rel] ?? "")) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------- rollout summaries

export function rolloutSummaryPath(root: string, filename: string): string {
  const safe = assertWorkspaceRel(filename);
  if (!safe.endsWith(".md")) {
    throw new Error(`rollout summary filename must end in .md: ${JSON.stringify(filename)}`);
  }
  return resolveWorkspacePath(root, `rollout_summaries/${safe}`);
}

export function readRolloutSummary(root: string, filename: string): string {
  rolloutSummaryPath(root, filename);
  return readWorkspaceText(root, `rollout_summaries/${filename}`);
}

export function writeRolloutSummary(root: string, filename: string, content: string): void {
  const path = rolloutSummaryPath(root, filename);
  withFileLock(lockPathFor(root, `rollout_summaries/${filename}`), () => {
    atomicWrite(path, content);
  });
}

export function deleteRolloutSummary(root: string, filename: string): void {
  deleteWorkspaceText(root, `rollout_summaries/${filename}`);
}

export function rolloutSlugs(root: string): string[] {
  return listWorkspaceFiles(root, "rollout_summaries")
    .map((rel) => rel.replace(/^rollout_summaries\//, ""))
    .filter((f) => f.endsWith(".md"));
}

// ---------------------------------------------------------- ad hoc notes

export const NOTE_FILENAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,79}\.md$/;

export function noteFilePath(root: string, filename: string): string {
  if (!NOTE_FILENAME_RE.test(filename)) {
    throw new Error(`invalid ad-hoc note filename: ${JSON.stringify(filename)}`);
  }
  return resolveWorkspacePath(root, `extensions/ad_hoc/notes/${filename}`);
}

export function readAdHocNoteFile(root: string, filename: string): string {
  noteFilePath(root, filename);
  return readWorkspaceText(root, `extensions/ad_hoc/notes/${filename}`);
}

export function writeAdHocNoteFile(root: string, filename: string, content: string): void {
  const path = noteFilePath(root, filename);
  withFileLock(lockPathFor(root, `extensions/ad_hoc/notes/${filename}`), () => {
    atomicWrite(path, content);
  });
}

export function deleteAdHocNoteFile(root: string, filename: string): void {
  deleteWorkspaceText(root, `extensions/ad_hoc/notes/${filename}`);
}

export function listAdHocNoteFiles(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(adHocNotesDir(root));
  } catch {
    return [];
  }
  const valid = names.filter((n) => n.endsWith(".md") && NOTE_FILENAME_RE.test(n)).sort();
  if (valid.length > MAX_WORKSPACE_FILES) {
    throw new Error(`workspace contains more than ${MAX_WORKSPACE_FILES} ad-hoc note files`);
  }
  return valid;
}


export { existsSync };
