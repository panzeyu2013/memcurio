export type AdHocKind = "remember" | "forget" | "update";
export interface AdHocNote {
    id: string;
    filename: string;
    kind: AdHocKind;
    content: string;
    createdAt: string;
    applied: boolean;
    /** v12 provenance (B7): the session that wrote the note; null for legacy
     *  rows, adopted orphan files and notes written without a session. */
    sessionId: string | null;
    /** v12 provenance: the channel/tool that wrote the note (e.g.
     *  "memory_remember", "adoption"); null when unknown. */
    origin: string | null;
    /** v12 revoke tombstone: a revoked note is never merged and never re-adopted,
     *  but its row and file are kept for audit. */
    revokedAt: string | null;
}
/** Options for {@link addAdHocNote}. Provenance is OPTIONAL: a caller without a
 *  session must still be able to write a note, it just records null. */
export interface AddAdHocNoteOptions {
    isPaused?: () => boolean;
    /** Host session id the note belongs to (recorded, never trusted as input). */
    sessionId?: string;
    /** Channel/tool that wrote the note ("memory_remember", "integration", …). */
    origin?: string;
}
/** Seed the ad-hoc instructions file once (codex's create_new(true) →
 *  AlreadyExists → Ok): an existing file — user edits included — is
 *  authoritative and must never be overwritten. The path is workspace-bounded
 *  (resolveWorkspacePath) and the create is exclusive (O_EXCL), so a file
 *  appearing between check and write can never be clobbered. Idempotent and
 *  cheap; safe on every plan/consolidation/list path. */
export declare function ensureAdHocInstructions(root: string): void;
/** Write an append-only ad-hoc memory note (mirrors codex's
 *  extensions/ad_hoc/notes). The note is consolidated on the next Phase 2 run;
 *  the model never edits memory files directly during sessions. The content
 *  cap lives in core so every entry point (plugin tools, future host services) shares it. */
export declare const MAX_ADHOC_NOTE_CHARS = 20000;
/** Hard quota for the notes directory. The workspace reader refuses more than
 *  MAX_WORKSPACE_FILES (4096) markdown files, which would wedge search,
 *  snapshot and planConsolidation for the WHOLE store; the note entry point
 *  must refuse growth long before that, with headroom for rollout summaries and
 *  skills (round-3 review S2). 512 notes and 8 MiB leave >3.5x room on the file
 *  count and stay far below the 1 MiB single-file cap on the byte side. */
export declare const MAX_ADHOC_NOTE_FILES = 512;
export declare const MAX_ADHOC_NOTES_BYTES: number;
export interface AdHocNotesUsage {
    /** Adoptable note files (regular *.md files, no hidden files/instructions). */
    files: number;
    bytes: number;
    maxFiles: number;
    maxBytes: number;
    /** True when the directory is at/over a quota (no new note fits). */
    overQuota: boolean;
}
/** Current notes-directory usage against the hard quota. Best effort: a file
 *  that vanishes between readdir and lstat is simply not counted. */
export declare function adHocNotesUsage(root: string): AdHocNotesUsage;
export declare function addAdHocNote(root: string, content: string, kind?: AdHocKind, options?: AddAdHocNoteOptions): Promise<AdHocNote>;
export declare function listAdHocNotes(root: string): Promise<AdHocNote[]>;
export interface PendingAdHocNotesOptions {
    /** Adopt orphan note files as pending remember notes. The execute path
     *  opts in explicitly; the dry-run plan path passes false so `memcurio
     *  plan` never mutates the store. Defaults to true (direct callers and
     *  tests rely on adoption). */
    adopt?: boolean;
    /** Settle missing/unresolvable never-applied rows as applied so the
     *  auto-consolidation work gate can clear. Defaults to true. */
    settle?: boolean;
}
/** Notes that still need consolidation: never-applied rows plus rows whose
 *  note file was edited after they were applied (codex-style: a note edit is
 *  new diff input and must be re-merged). The file is the source of truth for
 *  content. Rows whose file is missing or unresolvable (deleted, symlink
 *  escape) have nothing to merge and are skipped — never-applied rows are
 *  marked applied with an adhoc.skip audit so the auto-consolidation work
 *  gate can clear instead of looping forever (settle=false keeps plan mode
 *  read-only). Orphan note files without a DB row (e.g. hand-written) are
 *  adopted as pending remember notes instead of being silently dropped
 *  (adopt=false keeps plan mode read-only). */
export declare function pendingAdHocNotes(root: string, opts?: PendingAdHocNotesOptions): Promise<AdHocNote[]>;
export declare function markAdHocNotesApplied(root: string, ids: string[]): Promise<void>;
/** Why a revoke was refused. "applied" is the important one: the note has
 *  already been merged into memory, so revoking the ROW would silently rewrite
 *  committed memory — the caller must use the forget/purge path instead. */
export type NoteRevokeReason = "applied" | "already_revoked" | "not_found";
export interface NoteRevokeResult {
    id: string;
    /** True only when THIS call tombstoned a never-applied note. */
    revoked: boolean;
    reason?: NoteRevokeReason;
    /** The note's file name (present whenever the row exists). */
    filename?: string;
    /** For an applied note: the only legal removal paths (a forget note rewrites
     *  derived memory through consolidation; purge is the operator deletion). */
    suggestedActions?: Array<"forget" | "purge">;
}
export interface RevokeNoteOptions {
    /** Free-text operator reason recorded in the audit row. */
    reason?: string;
    isPaused?: () => boolean;
}
/**
 * Revoke ONE ad-hoc note (B7). Revocation is a tombstone, never a deletion:
 *  - only a NEVER-APPLIED note is revocable (an applied note is already part of
 *    the summary; its removal goes through the forget/purge path);
 *  - the note file and the row are kept (the append-only note contract and the
 *    audit trail both depend on them), only revoked_at is set;
 *  - the tombstone is audited as `notes.revoked` (a refusal as
 *    `notes.revoke_rejected`), so a silent revocation is impossible.
 */
export declare function revokeNote(root: string, id: string, options?: RevokeNoteOptions): Promise<NoteRevokeResult>;
/** A note plus its on-disk state, for the operator/UI provenance surface. */
export interface AdHocNoteExtended extends AdHocNote {
    /** The file still exists on disk (revocation never deletes it). */
    fileExists: boolean;
    /** File size in bytes; null when the file is gone or not a regular file. */
    fileBytes: number | null;
}
/** Every note row INCLUDING revoked and applied ones, with provenance and the
 *  file state. The read face of B7: listAdHocNotes (the merge-pipeline read)
 *  and this extended view never disagree because they share the rows table. */
export declare function listNotesExtended(root: string): Promise<AdHocNoteExtended[]>;
/** Options for {@link compactRevokedNotes}. */
export interface CompactRevokedNotesOptions {
    /** A tombstone must be STRICTLY older than this many days to be reclaimed.
     *  The age is measured on `revoked_at` (the tombstone), never on the note's
     *  creation time: a note revoked yesterday is still recent evidence. */
    olderThanDays: number;
    /** Clock seam for a deterministic cutoff (tests, replaying an operator
     *  action); defaults to the current time. */
    now?: Date;
}
/** Outcome of {@link compactRevokedNotes}. */
export interface NoteCompactionResult {
    /** Revoked note rows deleted by THIS call (each one also had its file
     *  removed, so it no longer counts toward the notes quota). */
    deleted: number;
    /** Note-file bytes removed together with those rows. A row whose file was
     *  already gone is counted as 0 bytes, never as an error. */
    bytes: number;
    /** The cutoff instant as ISO-8601: only tombstones strictly older qualify. */
    cutoff: string;
    /** Candidates KEPT because the file could not be removed safely (a
     *  non-regular file or a symlink escape in place of the note file, or an
     *  unlink failure). A row is never deleted without its file: a surviving
     *  tombstone row keeps the file from being re-adopted as a fresh note. */
    retained: number;
}
/**
 * Reclaim quota from REVOKED ad-hoc notes (B7 follow-up). Revocation is a
 * tombstone, not a deletion, and the file-count/byte quota counts the
 * tombstoned files until this compaction removes them. The deletion is
 * deliberately narrow:
 *  - only rows with a non-null `revoked_at` strictly older than the cutoff are
 *    considered: applied and pending notes are never touched (an applied note
 *    is committed memory; a pending one is still consolidation input);
 *  - the note FILE is removed first and the row second: a row whose file cannot
 *    be removed safely is kept, so a still-present file can never become an
 *    orphan that adoption re-imports after the tombstone row is gone;
 *  - the row delete is guarded again in SQL (`applied = 0`,
 *    `revoked_at < cutoff`), and the delete plus the `notes.compacted` audit row
 *    share one transaction.
 *
 * The security-ledger mirror (`notes.compacted`) is written by the operator
 * surface (scripts/memcurio-restore.ts) that owns actor/opt-in evidence, the
 * same split as notes.revoked (core audit → api/CLI ledger mirror).
 */
export declare function compactRevokedNotes(root: string, options: CompactRevokedNotesOptions): Promise<NoteCompactionResult>;
