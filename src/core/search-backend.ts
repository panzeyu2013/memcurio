/**
 * Search backends for `memory_search` (B5).
 *
 * A backend only COLLECTS candidate lines (plus the document frequencies the
 * IDF scorer needs); ranking, de-duplication, the per-file cap, injection
 * filtering and usage telemetry stay in search.ts and are shared by every
 * backend, so switching the backend changes RECALL, never the result contract.
 *
 * - `lexical` is the original full-workspace scan: the default, and still the
 *   reference behavior.
 * - `fts5` answers from the derived {@link ./search-index.ts} index. Its
 *   candidate set is a superset of the lexical scan for CJK bigram matches
 *   (two-character queries are the motivating case: unicode61 alone can never
 *   match a Han run) and for word-prefix ASCII matches; the lexical scanner's
 *   arbitrary mid-word ASCII substring recall is deliberately not reproduced,
 *   which is why `lexical` stays the default. Any FTS5 failure — index not an
 *   FTS5 table/missing, corrupt rows, a store that cannot be opened — falls back
 *   to the lexical backend and the caller audits `search.backend_fallback`; a
 *   search must never fail just because its accelerator did.
 *
 * Both backends also scan unapplied ad-hoc notes: those are dynamic DB content,
 * not workspace files, and a note the agent just wrote must be findable before
 * the next consolidation folds it into MEMORY.md. Revoked notes are NOT
 * candidates (B7: a tombstoned note is permanently out of the merge pipeline).
 */
import { Index } from "./db.js";
import { lenientFileStat } from "./lenient.js";
import { indexDb } from "./paths.js";
import { sanitizeForInjection } from "./sanitize.js";
import {
  SEARCH_INDEX_MAX_CANDIDATES,
  ensureSearchIndex,
  searchIndexQueryExpression,
  searchIndexTermExpression,
  searchableRels,
} from "./search-index.js";
import { utf8ByteLength } from "./utf8.js";
import { listWorkspaceFiles, readWorkspaceText } from "./workspace.js";

export type SearchBackendKind = "lexical" | "fts5";

/** Production default: the byte-for-byte reference path. The settings switch
 *  and A/B runs opt into `fts5` explicitly. */
export const DEFAULT_SEARCH_BACKEND: SearchBackendKind = "lexical";

/** Normalize an untrusted backend value: only the literal "fts5" selects the
 *  index path; everything else (absent, malformed, a stale settings document)
 *  falls back to the default backend instead of failing the search. */
export function normalizeSearchBackend(value: unknown): SearchBackendKind {
  return value === "fts5" ? "fts5" : DEFAULT_SEARCH_BACKEND;
}

/** Per-call scan budget shared with search.ts (its public opts override them). */
export interface SearchBudgets {
  maxScanBytes: number;
  maxScanLines: number;
  maxScanMs: number;
}

/** The one candidate shape the shared scorer understands. */
export interface CandidateLine {
  rel: string;
  line: number;
  text: string;
  pending: boolean;
  /** Occurrences of each query term in `text` (only terms with count > 0). */
  counts: Map<string, number>;
}

export interface CandidateCollection {
  candidates: CandidateLine[];
  /** Document frequency per query term over the scanned corpus (IDF input). */
  documentFrequency: Map<string, number>;
  /** Lines the scan scored against (the IDF denominator). */
  lineCount: number;
  /** Matching lines withheld by the injection scanner. */
  blocked: number;
  /** Files the scan had to skip, in the `warn.search_skip` audit shape. */
  skipped: string[];
  /** A scan budget (or the index build) stopped the collection early. */
  truncated: boolean;
}

export interface SearchQuery {
  /** Expanded query terms (see queryTerms in search.ts), not the raw words. */
  terms: readonly string[];
  /** Lowercased multi-word phrase for the phrase bonus. */
  phrase: string;
}

export interface SearchBackend {
  readonly kind: SearchBackendKind;
  collect(root: string, query: SearchQuery, budgets: SearchBudgets): Promise<CandidateCollection>;
}

export interface SearchBackendFallback {
  backend: SearchBackendKind;
  reason: string;
}

export interface CollectedCandidates extends CandidateCollection {
  backend: SearchBackendKind;
  /** Present when an `fts5` attempt threw and the lexical backend answered. */
  fallback?: SearchBackendFallback;
}

/** Unapplied, non-revoked ad-hoc notes from the state DB. A bare or unreadable
 *  store simply has none — search must keep working on a workspace with no
 *  index. The two predicates are the ONE pending definition: applied notes are
 *  already in the handbook (double-reporting them would double-count) and
 *  revoked notes are permanently out of the pipeline (B7). */
async function pendingNotes(root: string): Promise<Array<{ filename: string; content: string }>> {
  try {
    const idx = await Index.create(indexDb(root));
    try {
      return idx
        .noteList()
        .filter((note) => !note.applied && note.revokedAt === null)
        .map((note) => ({ filename: note.filename, content: note.content }));
    } finally {
      idx.close();
    }
  } catch {
    return [];
  }
}

/** Occurrences of one term in an already lowercased line (non-overlapping
 *  steps so a term cannot count itself). */
export function countOccurrences(lower: string, word: string): number {
  if (word === "") {
    return 0;
  }
  let count = 0;
  let idx = lower.indexOf(word);
  while (idx >= 0) {
    count += 1;
    idx = lower.indexOf(word, idx + Math.max(1, word.length));
  }
  return count;
}

function countTermOccurrences(text: string, terms: readonly string[]): Map<string, number> {
  const lower = text.toLowerCase();
  const counts = new Map<string, number>();
  for (const term of terms) {
    const count = countOccurrences(lower, term);
    if (count > 0) {
      counts.set(term, count);
    }
  }
  return counts;
}

/** The original two-pass lexical scan, moved verbatim behind the backend
 *  interface. Byte/line/wall-clock budgets are per call; a truncated scan
 *  surfaces `truncated` instead of a silently partial answer. */
async function collectLexical(root: string, query: SearchQuery, budgets: SearchBudgets): Promise<CandidateCollection> {
  const candidates: CandidateLine[] = [];
  const documentFrequency = new Map<string, number>();
  const skipped: string[] = [];
  let blocked = 0;
  let lineCount = 0;
  let scannedBytes = 0;
  const startedAt = Date.now();
  let scanCapped = false;
  let capReason = "";
  const timeBudgetExhausted = (): boolean => Date.now() - startedAt > budgets.maxScanMs;
  const scan = (rel: string, text: string, pending: boolean): boolean => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      lineCount += 1;
      if (lineCount > budgets.maxScanLines) {
        capReason = `line budget ${String(budgets.maxScanLines)} lines`;
        return false;
      }
      // Wall clock is sampled, not per line: a coarse check every 2048 lines
      // bounds the blocked loop without turning the scan into a timer loop.
      if ((lineCount & 0x7ff) === 0 && timeBudgetExhausted()) {
        capReason = `time budget ${String(budgets.maxScanMs)}ms`;
        return false;
      }
      const counts = countTermOccurrences(line, query.terms);
      if (counts.size === 0) {
        continue;
      }
      // Document frequency counts every matching line, blocked ones included:
      // a promptware line is still a document the term occurs in (the lexical
      // scanner has always scored this way and the A/B comparison relies on it).
      for (const term of counts.keys()) {
        documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
      }
      if (!sanitizeForInjection(line).safe) {
        blocked += 1;
        continue;
      }
      candidates.push({ rel, line: i + 1, text: line, pending, counts });
    }
    return true;
  };
  for (const rel of searchableRels(listWorkspaceFiles(root))) {
    if (scanCapped) break;
    // A6: one hand-edited >1 MiB file must not wedge the whole search. Skip it
    // with an audit row; the remaining files still answer.
    const stat = lenientFileStat(root, rel);
    if (!stat.exists) continue;
    if (!stat.isFile) {
      skipped.push(`${rel} (not a file)`);
      continue;
    }
    if (stat.oversize) {
      skipped.push(`${rel} (${String(stat.bytes)}B)`);
      continue;
    }
    let text: string;
    try {
      text = readWorkspaceText(root, rel);
    } catch {
      // A file that cannot be read (permission, race, encoding) is skipped
      // like an oversize one instead of failing the entire search.
      skipped.push(`${rel} (unreadable)`);
      continue;
    }
    // Charge real UTF-8 bytes (round-3 O7): text.length is UTF-16 code units,
    // which under-charged CJK by up to 3x and let ~96 MiB of text through a
    // nominal 32 MiB budget.
    const fileBytes = utf8ByteLength(text);
    if (scannedBytes + fileBytes > budgets.maxScanBytes) {
      skipped.push(`${rel} (scan budget ${String(scannedBytes)}B of ${String(budgets.maxScanBytes)}B)`);
      scanCapped = true;
      break;
    }
    if (timeBudgetExhausted()) {
      skipped.push(`${rel} (time budget ${String(budgets.maxScanMs)}ms)`);
      scanCapped = true;
      break;
    }
    scannedBytes += fileBytes;
    if (!scan(rel, text, false)) {
      skipped.push(`${rel} (${capReason})`);
      scanCapped = true;
      break;
    }
  }
  // Unapplied ad-hoc notes are searchable too: a note the agent just wrote must
  // be findable before the next consolidation folds it into MEMORY.md (the
  // workspace scan cannot see it — notes live outside searchableRels). They
  // share the same per-call budgets, so a poisoned store cannot bypass them.
  for (const note of scanCapped ? [] : await pendingNotes(root)) {
    const noteRel = `extensions/ad_hoc/notes/${note.filename}`;
    const noteBytes = utf8ByteLength(note.content);
    if (scannedBytes + noteBytes > budgets.maxScanBytes) {
      skipped.push(`${noteRel} (scan budget ${String(scannedBytes)}B of ${String(budgets.maxScanBytes)}B)`);
      scanCapped = true;
      break;
    }
    if (timeBudgetExhausted()) {
      skipped.push(`${noteRel} (time budget ${String(budgets.maxScanMs)}ms)`);
      scanCapped = true;
      break;
    }
    scannedBytes += noteBytes;
    if (!scan(noteRel, note.content, true)) {
      skipped.push(`${noteRel} (${capReason})`);
      scanCapped = true;
      break;
    }
  }
  return { candidates, documentFrequency, lineCount, blocked, skipped, truncated: scanCapped };
}

/** Index-backed candidate collection. Document frequency comes straight from
 *  the token index (one MATCH count per query term) so IDF keeps the same
 *  corpus-wide meaning as the lexical scan; the sampled line count is persisted
 *  in the index meta for the same reason. */
async function collectFts5(root: string, query: SearchQuery, budgets: SearchBudgets): Promise<CandidateCollection> {
  const index = await Index.create(indexDb(root));
  try {
    const { meta } = await ensureSearchIndex(root, { index });
    const candidates: CandidateLine[] = [];
    const documentFrequency = new Map<string, number>();
    const skipped: string[] = [];
    let blocked = 0;
    let lineCount = meta.lineCount;
    let truncated = meta.truncated;
    const expression = searchIndexQueryExpression(query.terms);
    const rows = expression === undefined ? [] : index.memoryFtsSearch(expression, SEARCH_INDEX_MAX_CANDIDATES);
    if (rows.length >= SEARCH_INDEX_MAX_CANDIDATES) {
      truncated = true;
    }
    for (const term of query.terms) {
      const termExpression = searchIndexTermExpression(term);
      if (termExpression === undefined) continue;
      const df = index.memoryFtsMatchCount(termExpression);
      if (df > 0) {
        documentFrequency.set(term, df);
      }
    }
    for (const row of rows) {
      if (row.blocked) {
        blocked += 1;
        continue;
      }
      const counts = countTermOccurrences(row.text, query.terms);
      // unicode61 folds case AND diacritics, so a token match can exist where
      // the literal term does not ("café" matches "cafe"). Such a line is not a
      // lexical candidate either; drop it instead of scoring zero counts.
      if (counts.size === 0) continue;
      candidates.push({ rel: row.rel, line: row.line, text: row.text, pending: false, counts });
    }
    // Unapplied ad-hoc notes live in the state DB, not in the workspace index;
    // scan them here with the per-call budget so a poisoned notes table cannot
    // bypass the scan ceiling.
    let noteBytes = 0;
    let noteLines = 0;
    let notesCapped = false;
    const notesStartedAt = Date.now();
    for (const note of await pendingNotes(root)) {
      const noteRel = `extensions/ad_hoc/notes/${note.filename}`;
      const bytes = utf8ByteLength(note.content);
      if (noteBytes + bytes > budgets.maxScanBytes) {
        skipped.push(`${noteRel} (scan budget ${String(noteBytes)}B of ${String(budgets.maxScanBytes)}B)`);
        truncated = true;
        break;
      }
      if (Date.now() - notesStartedAt > budgets.maxScanMs) {
        skipped.push(`${noteRel} (time budget ${String(budgets.maxScanMs)}ms)`);
        truncated = true;
        break;
      }
      noteBytes += bytes;
      const lines = note.content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        noteLines += 1;
        lineCount += 1;
        if (noteLines > budgets.maxScanLines) {
          skipped.push(`${noteRel} (line budget ${String(budgets.maxScanLines)} lines)`);
          truncated = true;
          notesCapped = true;
          break;
        }
        const line = lines[i] ?? "";
        const counts = countTermOccurrences(line, query.terms);
        if (counts.size === 0) continue;
        for (const term of counts.keys()) {
          documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
        }
        if (!sanitizeForInjection(line).safe) {
          blocked += 1;
          continue;
        }
        candidates.push({ rel: noteRel, line: i + 1, text: line, pending: true, counts });
      }
      if (notesCapped) break;
    }
    return { candidates, documentFrequency, lineCount, blocked, skipped, truncated };
  } finally {
    index.close();
  }
}

export const LEXICAL_SEARCH_BACKEND: SearchBackend = { kind: "lexical", collect: collectLexical };
export const FTS5_SEARCH_BACKEND: SearchBackend = { kind: "fts5", collect: collectFts5 };

export function searchBackendFor(kind: SearchBackendKind): SearchBackend {
  return kind === "fts5" ? FTS5_SEARCH_BACKEND : LEXICAL_SEARCH_BACKEND;
}

/** Collect candidates from the requested backend. The `fts5` attempt is the
 *  only fallible step: on any throw the lexical backend answers and the caller
 *  receives the fallback reason so it can audit `search.backend_fallback`. */
export async function collectCandidates(
  root: string,
  query: SearchQuery,
  budgets: SearchBudgets,
  requested: unknown = DEFAULT_SEARCH_BACKEND,
): Promise<CollectedCandidates> {
  const backend = searchBackendFor(normalizeSearchBackend(requested));
  if (backend.kind !== "fts5") {
    return { ...(await backend.collect(root, query, budgets)), backend: backend.kind };
  }
  try {
    return { ...(await backend.collect(root, query, budgets)), backend: backend.kind };
  } catch (error) {
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const collection = await LEXICAL_SEARCH_BACKEND.collect(root, query, budgets);
    return { ...collection, backend: "lexical", fallback: { backend: "lexical", reason } };
  }
}
