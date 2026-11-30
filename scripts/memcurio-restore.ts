#!/usr/bin/env bun
/**
 * Operator CLI for the A8 restore surface (MEMORY.md / memory_summary.md), the
 * R1R-2 conflict convergence surface, the B7 note-revocation surface and the G4
 * security-ledger verification surface.
 *
 * This is deliberately NOT a package bin: these are operator actions on a live
 * store, not model tools. Run it from the repository (or from an installed
 * package's source checkout) with bun:
 *
 *   bun scripts/memcurio-restore.ts list  --root <store> [--rel MEMORY.md]
 *   bun scripts/memcurio-restore.ts plan  --root <store> --rel MEMORY.md [--source latest|<entry>]
 *   bun scripts/memcurio-restore.ts apply --root <store> --rel memory_summary.md \
 *       --source <entry> --confirm <sha12> [--dry-run] [--allow-degraded] \
 *       [--allow-unsafe] [--actor ops]
 *   bun scripts/memcurio-restore.ts conflicts list --root <store> [--json]
 *   bun scripts/memcurio-restore.ts conflicts resolve --root <store> --id <bundle-id> \
 *       --resolution rollback-to-before|accept-current [--actor ops] [--json]
 *   bun scripts/memcurio-restore.ts notes list --root <store> [--json]
 *   bun scripts/memcurio-restore.ts notes revoke --root <store> --id <note-id> \
 *       [--reason <text>] [--actor ops] [--json]
 *   bun scripts/memcurio-restore.ts notes compact --root <store> \
 *       --revoked-before <days> --confirm [--actor ops] [--json]
 *   bun scripts/memcurio-restore.ts security verify --root <store> [--json]
 *   bun scripts/memcurio-restore.ts security verify --root <store> --repair-head \
 *       --confirm [--actor ops] [--json]
 *   bun scripts/memcurio-restore.ts security list --root <store> \
 *       [--limit <n>] [--action <action|prefix.*>] [--json]
 *
 * Restored bytes are fail-closed on the injection scan (R3-G5): a history
 * source that matches an injection pattern is refused unless the operator
 * passes --allow-unsafe, and that write is audited separately as
 * restore.applied_unsafe. Injection is the only thing --allow-unsafe relaxes:
 * provenance, CAS/confirm and the lease still apply. --allow-degraded stays
 * independent (provenance only).
 *
 * Trust model: this is an operator surface, not a model tool. --actor is
 * self-reported and the history ring is not authenticated, so any process that
 * can write the store can run these commands; the lease/CAS checks are
 * accidental-corruption guards, not an identity boundary.
 *
 * `security verify --repair-head --confirm` is the explicit recovery path for a
 * missing/inconsistent head checkpoint (`state/security-head.json`): the chain is
 * verified first and a broken chain is refused, otherwise the head is rebuilt
 * from the ledger files and a `security.repaired` event records the mismatch.
 * Without `--confirm` it is a usage error; a consistent head is a no-op.
 *
 * Exit codes: 0 success, 1 refused/failed (a `security verify` finding is a
 * failure too), 2 usage error.
 */
import { statSync } from "node:fs";

import {
  integrationResolveConflict,
  inspectConflictBundles,
  listNotesExtended,
  listSecurityEvents,
  revokeNote,
  verifySecurityLedger,
} from "../src/api.js";
import { indexDb, rootDir } from "../src/core/paths.js";
import { purgeRollout } from "../src/core/purge.js";
import type { PurgeResult } from "../src/core/purge.js";
import { recordSecurityEvent, repairSecurityLedgerHead, securityLedgerReadError } from "../src/core/security-ledger.js";
import type { SecurityLedgerHeadRepairResult } from "../src/core/security-ledger.js";
import { compactRevokedNotes } from "../src/core/adhoc.js";
import type { NoteCompactionResult } from "../src/core/adhoc.js";
import {
  RESTORE_RELS,
  RestoreError,
  executeRestore,
  listRestoreHistory,
  planRestore,
} from "../src/core/restore.js";
import type { RestoreHistoryEntry, RestorePlan, RestoreRel, RestoreResult } from "../src/core/restore.js";
import type {
  AdHocNoteExtended,
  ConflictBundleInfo,
  ConflictResolution,
  ConflictResolveResult,
  NoteRevokeResult,
  SecurityEvent,
  SecurityLedgerVerification,
} from "../src/api.js";

const USAGE = [
  "usage: bun scripts/memcurio-restore.ts <command> [options]",
  "",
  "commands:",
  "  list    list the state/history ring entries available for restore",
  "  plan    resolve a source + current file into a CAS-bound restore plan",
  "  apply   run the plan under the workspace write lease (requires --confirm)",
  "  conflicts list     list parked generation-conflict bundles",
  "  conflicts resolve  converge one bundle to its legal side (--id + --resolution)",
  "  notes list         list ad-hoc notes with provenance/revoke state",
  "  notes revoke       tombstone ONE never-applied note (--id); an applied note",
  "                     is already merged memory and is refused (use forget/purge)",
  "  notes compact      delete revoked notes whose tombstone is older than",
  "                     --revoked-before <days>, reclaiming the notes quota;",
  "                     requires --confirm (the note files and rows are removed)",
  "  security verify    recompute the security ledger hash chain and compare it",
  "                     with state/security-head.json (detects a deleted month",
  "                     file or trimmed tail lines); exit 1 on any mismatch",
  "                     --repair-head --confirm: explicitly rebuild a missing/",
  "                     mismatched head from the ledger files (refused when the",
  "                     chain itself is broken; appends security.repaired evidence)",
  "  security list      list recorded security events, newest first",
  "  purge              hard-delete ONE rollout (stage row, artifact, derived",
  "                     index/block state, sessions/jobs, audit references and",
  "                     cited Markdown); requires --rollout-key and --confirm",
  "",
  "options:",
  "  --root <dir>        store root (default: $MEMCURIO_ROOT or ~/.memcurio)",
  "  --rel <file>        MEMORY.md | memory_summary.md (required for plan/apply)",
  "  --source <name>     \"latest\" or a state/history entry name (default: latest)",
  "  --confirm <sha12>   current file sha256 prefix printed by plan (required for apply);",
  "                      a bare --confirm acknowledges security verify --repair-head,",
  "                      notes compact or purge (any other command is a usage error)",
  "  --repair-head       security verify: rebuild state/security-head.json (requires",
  "                      --confirm; exit 1 when the chain is broken, 2 without --confirm)",
  "  --id <value>        conflict bundle id (conflicts resolve) or note id",
  "                      (notes revoke)",
  "  --reason <text>     operator reason recorded with a note revocation",
  "  --revoked-before <days>",
  "                      notes compact: only tombstones older than this many whole",
  "                      days are deleted (0..1000000; required; 0 = every revoked",
  "                      note)",
  "  --limit <n>         security list: events to print (default 200)",
  "  --action <value>    security list: exact action or a \"restore.*\" prefix",
  "  --rollout-key <key> purge: the stage-1 rollout key (host|session)",
  "  --export <path>     purge: also scrub this JSONL export (repeatable; a",
  "                      malformed export refuses the whole purge)",
  "  --resolution <value>",
  "                      rollback-to-before | accept-current (required; the",
  "                      committed SQLite marker decides which one is legal)",
  "  --actor <name>      operator identity recorded in the audit row (default: operator)",
  "  --dry-run           apply only: validate everything inside the lease, write nothing",
  "  --allow-degraded    accept history whose citations exist only as files",
  "  --allow-unsafe      write history bytes that match an injection pattern",
  "                      (default: refuse; audited as restore.applied_unsafe)",
  "  --json              machine-readable output",
  "  -h, --help          show this help",
].join("\n");

class UsageError extends Error {}

type CliCommand =
  | "list"
  | "plan"
  | "apply"
  | "conflicts.list"
  | "conflicts.resolve"
  | "notes.list"
  | "notes.revoke"
  | "notes.compact"
  | "security.verify"
  | "security.list"
  | "purge";

interface CliArgs {
  command: CliCommand;
  root: string;
  rel?: RestoreRel;
  source: string;
  confirm?: string;
  id?: string;
  resolution?: ConflictResolution;
  actor?: string;
  /** Note id for `notes revoke` (a bare --id is command-scoped). */
  noteId?: string;
  /** `notes compact`: only tombstones strictly older than this many days. */
  revokedBeforeDays?: number;
  /** Operator reason recorded with a note revocation. */
  reason?: string;
  /** `security list`: how many events to print (default 200). */
  limit?: number;
  /** `security list`: exact action, or a prefix when it ends with ".*". */
  action?: string;
  /** `purge`: the stage-1 rollout key to hard-delete. */
  rolloutKey?: string;
  /** `purge`: JSONL exports to scrub in the same run. */
  exportPaths: string[];
  dryRun: boolean;
  allowDegraded: boolean;
  /** R3-G5: write history bytes that trip the injection scan (fail-closed by
   *  default). Only meaningful for apply. */
  allowUnsafe: boolean;
  /** `security verify`: rebuild a missing/inconsistent head checkpoint instead
   *  of only reporting it (requires --confirm). */
  repairHead: boolean;
  json: boolean;
}

function takeValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`${flag} requires a value`);
  }
  return value;
}

function assertRel(value: string | undefined): RestoreRel {
  if (value === undefined) {
    throw new UsageError("--rel is required (MEMORY.md or memory_summary.md)");
  }
  if (!(RESTORE_RELS as readonly string[]).includes(value)) {
    throw new UsageError(`--rel must be one of ${RESTORE_RELS.join(", ")}`);
  }
  return value as RestoreRel;
}

/** Positional command words. `conflicts`, `notes` and `security` take a
 *  subcommand; a stray extra word is a usage error instead of being silently
 *  ignored. */
const SUBCOMMANDS: Record<string, readonly string[]> = {
  conflicts: ["list", "resolve"],
  notes: ["list", "revoke", "compact"],
  security: ["verify", "list"],
};

function parseCommand(positionals: readonly string[]): CliCommand {
  const first = positionals[0];
  if (first === undefined) {
    throw new UsageError("missing command");
  }
  const subs = SUBCOMMANDS[first];
  if (subs !== undefined) {
    const second = positionals[1];
    if (second === undefined) {
      throw new UsageError(`${first} requires a subcommand (${subs.join(" or ")})`);
    }
    if (!subs.includes(second)) {
      throw new UsageError(`unknown ${first} subcommand: ${second}`);
    }
    if (positionals.length > 2) {
      throw new UsageError(`unexpected argument: ${positionals[2] ?? ""}`);
    }
    return `${first}.${second}` as CliCommand;
  }
  if (first === "list" || first === "plan" || first === "apply" || first === "purge") {
    if (positionals.length > 1) {
      throw new UsageError(`unexpected argument: ${positionals[1] ?? ""}`);
    }
    return first;
  }
  throw new UsageError(`unknown command: ${first}`);
}

/** `notes compact --revoked-before <days>`: a non-negative whole number of
 *  days. The upper bound keeps the computed cutoff a representable instant
 *  (and turns a nonsense value into a usage error instead of a Date throw). */
function assertRevokedBeforeDays(value: string | undefined): number {
  if (value === undefined) {
    throw new UsageError("--revoked-before is required for notes compact");
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new UsageError("--revoked-before must be a non-negative integer number of days");
  }
  const days = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(days) || days > 1_000_000) {
    throw new UsageError("--revoked-before must be between 0 and 1000000 days");
  }
  return days;
}

function assertResolution(value: string | undefined): ConflictResolution {
  if (value === undefined) {
    throw new UsageError("--resolution is required for conflicts resolve (rollback-to-before or accept-current)");
  }
  if (value !== "rollback-to-before" && value !== "accept-current") {
    throw new UsageError("--resolution must be rollback-to-before or accept-current");
  }
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  const positionals: string[] = [];
  let root: string | undefined;
  let rel: string | undefined;
  let source = "latest";
  let confirm: string | undefined;
  let id: string | undefined;
  let resolution: string | undefined;
  let actor: string | undefined;
  let reason: string | undefined;
  let revokedBefore: string | undefined;
  let limit: string | undefined;
  let action: string | undefined;
  let rolloutKey: string | undefined;
  const exportPaths: string[] = [];
  let dryRun = false;
  let allowDegraded = false;
  let allowUnsafe = false;
  let repairHead = false;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "-h" || arg === "--help") {
      throw new UsageError(USAGE);
    }
    if (arg === "--root") {
      root = takeValue(argv, ++index, "--root");
      continue;
    }
    if (arg === "--rel") {
      rel = takeValue(argv, ++index, "--rel");
      continue;
    }
    if (arg === "--source") {
      source = takeValue(argv, ++index, "--source");
      continue;
    }
    if (arg === "--confirm") {
      // apply echoes the plan's sha12; `security verify --repair-head` only needs
      // an explicit acknowledgement, so a bare trailing --confirm is accepted
      // here and rejected for apply below (a value is still read when present).
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        confirm = "";
        continue;
      }
      confirm = takeValue(argv, ++index, "--confirm");
      continue;
    }
    if (arg === "--id") {
      id = takeValue(argv, ++index, "--id");
      continue;
    }
    if (arg === "--resolution") {
      resolution = takeValue(argv, ++index, "--resolution");
      continue;
    }
    if (arg === "--actor") {
      actor = takeValue(argv, ++index, "--actor");
      continue;
    }
    if (arg === "--reason") {
      reason = takeValue(argv, ++index, "--reason");
      continue;
    }
    if (arg === "--revoked-before") {
      revokedBefore = takeValue(argv, ++index, "--revoked-before");
      continue;
    }
    if (arg === "--limit") {
      limit = takeValue(argv, ++index, "--limit");
      continue;
    }
    if (arg === "--action") {
      action = takeValue(argv, ++index, "--action");
      continue;
    }
    if (arg === "--rollout-key") {
      rolloutKey = takeValue(argv, ++index, "--rollout-key");
      continue;
    }
    if (arg === "--export") {
      exportPaths.push(takeValue(argv, ++index, "--export"));
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-degraded") {
      allowDegraded = true;
      continue;
    }
    if (arg === "--allow-unsafe") {
      allowUnsafe = true;
      continue;
    }
    if (arg === "--repair-head") {
      repairHead = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  const command = parseCommand(positionals);
  const args: CliArgs = {
    command,
    root: root?.trim() || rootDir(),
    source,
    dryRun,
    allowDegraded,
    allowUnsafe,
    repairHead,
    json,
    exportPaths,
  };
  if (rel !== undefined) {
    args.rel = assertRel(rel);
  }
  if (confirm !== undefined) {
    args.confirm = confirm;
  }
  if (actor !== undefined) {
    args.actor = actor;
  }
  if (reason !== undefined) {
    if (command !== "notes.revoke") {
      throw new UsageError("--reason is only valid for notes revoke");
    }
    args.reason = reason;
  }
  if ((command === "plan" || command === "apply") && args.rel === undefined) {
    throw new UsageError("--rel is required for plan/apply");
  }
  if (dryRun && command !== "apply") {
    // --dry-run is a "write nothing" promise, but only apply writes. Every other
    // command silently ignored the flag before this guard: a head repair with
    // --dry-run still appended evidence and rebuilt the checkpoint (C7 P1).
    throw new UsageError("--dry-run is only valid for apply");
  }
  if (repairHead) {
    if (command !== "security.verify") {
      throw new UsageError("--repair-head is only valid for security verify");
    }
    if (confirm === undefined) {
      // Rebuilding the head is a deliberate write: never infer the opt-in.
      throw new UsageError("--repair-head requires --confirm to write the rebuilt head");
    }
  } else if (command === "apply") {
    if (confirm === "") {
      // apply needs the plan's sha prefix; a bare flag is not a confirmation.
      throw new UsageError("--confirm requires a value for apply (copy the sha prefix printed by plan)");
    }
  } else if (command === "notes.compact") {
    if (confirm === undefined) {
      // Compaction permanently removes revoked note files/rows: the operator
      // must opt in explicitly, never get it by default.
      throw new UsageError("--confirm is required for notes compact (it permanently deletes revoked note files)");
    }
  } else if (command === "purge") {
    if (confirm === undefined) {
      // A hard purge is irreversible privacy deletion: never infer the opt-in.
      throw new UsageError("--confirm is required for purge (it permanently deletes evidence)");
    }
    if (rolloutKey === undefined) {
      throw new UsageError("--rollout-key is required for purge");
    }
  } else if (confirm !== undefined) {
    // --confirm is CAS evidence for apply and the explicit opt-in for the head
    // repair; a read-only command must not accept it silently (C7 P2).
    throw new UsageError("--confirm is only valid for apply or security verify --repair-head");
  }
  if (command === "apply" && !dryRun && (args.confirm === undefined || args.confirm === "")) {
    throw new UsageError("--confirm is required for apply (copy it from the plan output)");
  }
  if (args.allowUnsafe && command !== "apply") {
    // A dangerous opt-in must never look like it did something on a read-only
    // command: refuse loudly instead of silently ignoring it.
    throw new UsageError("--allow-unsafe is only valid for apply");
  }
  if (limit !== undefined) {
    if (command !== "security.list") {
      throw new UsageError("--limit is only valid for security list");
    }
    const parsed = /^\d+$/.test(limit.trim()) ? Number.parseInt(limit.trim(), 10) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new UsageError("--limit must be a positive integer");
    }
    args.limit = parsed;
  }
  if (action !== undefined) {
    if (command !== "security.list") {
      throw new UsageError("--action is only valid for security list");
    }
    args.action = action;
  }
  if (rolloutKey !== undefined) {
    if (command !== "purge") {
      throw new UsageError("--rollout-key is only valid for purge");
    }
    args.rolloutKey = rolloutKey;
  }
  if (exportPaths.length > 0) {
    if (command !== "purge") {
      throw new UsageError("--export is only valid for purge");
    }
    args.exportPaths = exportPaths;
  }
  if (revokedBefore !== undefined) {
    if (command !== "notes.compact") {
      throw new UsageError("--revoked-before is only valid for notes compact");
    }
    args.revokedBeforeDays = assertRevokedBeforeDays(revokedBefore);
  } else if (command === "notes.compact") {
    throw new UsageError("--revoked-before is required for notes compact");
  }
  if (command === "conflicts.resolve") {
    if (id === undefined) {
      throw new UsageError("--id is required for conflicts resolve");
    }
    args.id = id;
    args.resolution = assertResolution(resolution);
  } else if (command === "notes.revoke") {
    if (id === undefined) {
      throw new UsageError("--id is required for notes revoke");
    }
    if (resolution !== undefined) {
      throw new UsageError("--resolution is only valid for conflicts resolve");
    }
    args.noteId = id;
  } else if (id !== undefined || resolution !== undefined) {
    throw new UsageError("--id/--resolution are only valid for conflicts resolve or notes revoke");
  }
  return args;
}

/** `security verify|list` must never read a missing or unreadable `--root` as a
 *  healthy empty ledger (R5 P2-2): the ledger readers are fail-soft, so before
 *  the guards they answered "0 event(s), chain ok" / "no security ledger
 *  events" for a store that does not exist. A missing root is a usage error
 *  (exit 2, the operator pointed at the wrong path); an existing but unreadable
 *  one is an operational failure (exit 1). */
function checkSecurityStoreRoot(root: string): { ok: true } | { ok: false; exitCode: 1 | 2; message: string } {
  try {
    const stats = statSync(root);
    if (!stats.isDirectory()) {
      return { ok: false, exitCode: 2, message: `store root is not a directory: ${root}` };
    }
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, exitCode: 2, message: `store root does not exist: ${root}` };
    }
    if (code === "ENOTDIR") {
      return { ok: false, exitCode: 2, message: `store root is not a directory: ${root}` };
    }
    return { ok: false, exitCode: 1, message: `store root is unreadable: ${root} (${code ?? String(err)})` };
  }
}

/** A hard purge must never run against a typo root: the plugin gate would
 *  create an empty store and report "nothing to purge" as if it were a healthy
 *  no-op. Require the store directory and its SQLite index to exist. */
function checkPurgeStoreRoot(root: string): { ok: true } | { ok: false; exitCode: 1 | 2; message: string } {
  const base = checkSecurityStoreRoot(root);
  if (!base.ok) {
    return base;
  }
  try {
    const stat = statSync(indexDb(root));
    if (!stat.isFile()) {
      return { ok: false, exitCode: 1, message: `store index is not a regular file: ${indexDb(root)}` };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, exitCode: 1, message: `store has no index.sqlite: ${root}` };
    }
    return { ok: false, exitCode: 1, message: `store index is unreadable: ${indexDb(root)} (${code ?? String(err)})` };
  }
  return { ok: true };
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 12)}…`;
}

function renderEntry(entry: RestoreHistoryEntry): string {
  return `${entry.rel}  ${entry.entry}  origin=${entry.origin}  created=${entry.createdAt}  ${String(entry.bytes)} B  sha256 ${shortHash(entry.sha256)}`;
}

function printList(entries: RestoreHistoryEntry[]): void {
  if (!entries.length) {
    console.log("restore history is empty (no state/history entries for the requested document)");
    return;
  }
  console.log(`restore history (${String(entries.length)} entries, newest first):`);
  for (const entry of entries) {
    console.log(`  ${renderEntry(entry)}`);
  }
}

function printPlan(plan: RestorePlan, args: CliArgs): void {
  console.log("restore plan");
  console.log(`  store       ${plan.root}`);
  console.log(`  document    ${plan.rel}`);
  console.log(`  source      ${plan.source.entry}`);
  console.log(`              origin=${plan.source.origin} created=${plan.source.createdAt} ${String(plan.source.bytes)} B sha256 ${shortHash(plan.source.sha256)}`);
  console.log(
    `  current     ${plan.current.present ? "present" : "missing"} ${String(plan.current.bytes)} B sha256 ${shortHash(plan.current.sha256)}`,
  );
  console.log(`  confirm     ${plan.confirm}`);
  console.log(`  target      ${String(plan.target.bytes)} B sha256 ${shortHash(plan.target.sha256)}`);
  const provenance = plan.provenance;
  console.log(
    `  provenance  checked=${provenance.checked ? "yes" : "n/a"} ok=${provenance.ok ? "yes" : "no"} degraded=${provenance.degraded ? "yes" : "no"}`
      + ` cited=${String(provenance.cited.length)} missing=${String(provenance.missing.length)} tombstoned=${String(provenance.tombstoned.length)} unbacked=${String(provenance.unbacked.length)}`,
  );
  for (const name of provenance.missing) {
    console.log(`              missing: rollout_summaries/${name}`);
  }
  for (const name of provenance.tombstoned) {
    console.log(`              tombstoned: rollout_summaries/${name}`);
  }
  for (const name of provenance.unbacked) {
    console.log(`              unbacked: rollout_summaries/${name}`);
  }
  const safety = plan.safety;
  console.log(`  safety      safe=${safety.safe ? "yes" : "no"} injection=${String(safety.injection.length)} secrets=${safety.secrets ? "yes" : "no"} summary_violation=${safety.summaryViolation ?? "none"}`);
  console.log(`  blockers    ${plan.blockers.length ? plan.blockers.join("; ") : "none"}`);
  for (const warning of plan.warnings) {
    console.log(`  warning     ${warning}`);
  }
  if (plan.blockers.length) {
    console.log("  next        resolve the blockers first (recovery/conflicts), then replan");
    return;
  }
  if (!plan.provenance.ok) {
    console.log("  next        provenance check blocks apply (missing/tombstoned citations); inspect the source entry");
    return;
  }
  if (plan.provenance.degraded && !args.allowDegraded) {
    console.log("  next        degraded provenance; rerun with --allow-degraded to accept the unbacked citation(s)");
    return;
  }
  const next = [
    "bun scripts/memcurio-restore.ts apply",
    `--root ${JSON.stringify(args.root)}`,
    `--rel ${plan.rel}`,
    `--source ${plan.source.entry}`,
    `--confirm ${plan.confirm}`,
  ];
  if (args.allowDegraded) {
    next.push("--allow-degraded");
  }
  if (plan.safety.injection.length > 0) {
    // Fail-closed on apply (R3-G5): the operator must copy the opt-in into the
    // command, exactly like --allow-degraded.
    next.push("--allow-unsafe");
  }
  console.log(`  next        ${next.join(" ")}`);
}

function printResult(result: RestoreResult): void {
  console.log(`restore ${result.status === "applied" ? "applied" : "validated (dry run, nothing written)"}`);
  console.log(`  store       ${result.root}`);
  console.log(`  document    ${result.rel}`);
  console.log(`  source      ${result.source.entry}`);
  console.log(`  previous    ${result.previous.present ? `present ${String(result.previous.bytes)} B sha256 ${shortHash(result.previous.sha256)}` : "missing"}`);
  console.log(`  written     ${String(result.written.bytes)} B sha256 ${shortHash(result.written.sha256)}`);
  console.log(`  backup      ${result.historyEntry ?? "none (current file was missing)"}`);
  console.log(`  degraded    ${result.degraded ? "yes" : "no"}`);
  console.log(`  actor       ${result.actor}`);
  console.log(`  audit       ${result.audit}`);
  for (const warning of result.warnings) {
    console.log(`  warning     ${warning}`);
  }
}

function printConflictList(bundles: readonly ConflictBundleInfo[]): void {
  if (!bundles.length) {
    console.log("no parked conflict bundles");
    return;
  }
  console.log(`parked conflict bundles (${String(bundles.length)}):`);
  for (const bundle of bundles) {
    const state = bundle.blocking ? "blocking" : "non-blocking";
    const reason = bundle.reason === undefined ? "" : ` reason=${bundle.reason}`;
    const at = bundle.at === undefined ? "" : ` at=${bundle.at}`;
    console.log(`  ${bundle.id}  ${state}${reason}${at}`);
    console.log(`    path ${bundle.path}`);
  }
  console.log("  next   conflicts resolve --root <store> --id <id> --resolution rollback-to-before|accept-current");
}

function printConflictResolve(result: ConflictResolveResult): void {
  console.log(`conflict resolved (${result.resolution})`);
  console.log(`  bundle      ${result.id}`);
  console.log(`  path        ${result.bundlePath}`);
  console.log(`  written     ${result.written.length ? result.written.join(", ") : "none"}`);
  console.log(`  kept        ${result.kept.length ? result.kept.join(", ") : "none"}`);
  console.log(`  unchanged   ${result.unchanged.length ? result.unchanged.join(", ") : "none"}`);
}

function formatNote(entry: AdHocNoteExtended): string {
  const applied = entry.applied ? "applied" : "pending";
  const revoked = entry.revokedAt === null ? "no" : `yes(${entry.revokedAt})`;
  const file = entry.fileExists
    ? `${entry.filename} (${String(entry.fileBytes ?? 0)} B)`
    : `${entry.filename} (file missing)`;
  return `${entry.id}  ${entry.kind}  ${applied}  revoked=${revoked}  ${file}  session=${entry.sessionId ?? "-"}  origin=${entry.origin ?? "-"}`;
}

function printNotes(entries: readonly AdHocNoteExtended[]): void {
  if (!entries.length) {
    console.log("no ad-hoc notes");
    return;
  }
  console.log(`ad-hoc notes (${String(entries.length)}):`);
  for (const entry of entries) {
    console.log(`  ${formatNote(entry)}`);
  }
}

function printNoteRevoke(result: NoteRevokeResult): void {
  if (result.revoked) {
    console.log("note revoked (tombstone; file and row are kept, consolidation will never merge it)");
    console.log(`  id          ${result.id}`);
    console.log(`  file        ${result.filename ?? "-"}`);
    console.log("  next        the note is excluded from pending work; forget/purge owns derived memory");
    return;
  }
  if (result.reason === "applied") {
    console.error(`note revocation refused (applied): ${result.id} is already merged into memory`);
    console.error("  use the memory write path instead: a forget note rewrites derived memory, purge removes the rollout");
    console.error(`  suggested   ${(result.suggestedActions ?? ["forget", "purge"]).join(" / ")}`);
    return;
  }
  console.error(`note revocation refused (${result.reason ?? "unknown"}): ${result.id}`);
}

function printNoteCompaction(result: NoteCompactionResult, days: number, actor: string): void {
  if (result.deleted === 0) {
    console.log(`notes compact: no revoked note is older than ${String(days)} day(s) (cutoff ${result.cutoff})`);
    if (result.retained > 0) {
      console.log(`  retained    ${String(result.retained)} candidate(s) with an unremovable note file`);
    }
    console.log(`  actor       ${actor}`);
    return;
  }
  console.log(`notes compacted (revoked older than ${String(days)} day(s), cutoff ${result.cutoff})`);
  console.log(`  deleted     ${String(result.deleted)} note(s), ${String(result.bytes)} B`);
  if (result.retained > 0) {
    console.log(`  retained    ${String(result.retained)} candidate(s) with an unremovable note file`);
  }
  console.log("  audit       notes.compacted (mirrored to the security ledger)");
  console.log(`  actor       ${actor}`);
}

function printSecurityEvents(events: readonly SecurityEvent[]): void {
  if (!events.length) {
    console.log("no security ledger events");
    return;
  }
  console.log(`security events (${String(events.length)}, newest first):`);
  for (const event of events) {
    console.log(`  seq ${String(event.seq)}  ${event.at}  ${event.action}  ns=${event.ns}  ${event.detail}`);
  }
}

/** Human-readable `security verify`: the chain result and the head checkpoint
 *  (the only way a deleted month file / trimmed tail is visible), plus the one
 *  action that resolves the recoverable states. */
function printPurge(result: PurgeResult): void {
  console.log(`hard purge ${result.rolloutKey} (artifact ${result.artifactFilename})`);
  console.log(`  exports     ${String(result.exportRecords)} record(s) scrubbed`);
  console.log(`  jobs        ${String(result.extractionJobs)} extraction job(s) removed`);
  console.log(`  sessions    ${String(result.sessionRows)} session row(s) removed`);
  console.log(`  audit       ${String(result.auditRows)} audit row(s) removed`);
  console.log(`  skills      ${String(result.skillsRemoved)} skill(s) removed`);
  console.log("  ledger      purge.hard recorded (counts only; the key is not repeated)");
  console.log("  next        security verify (the purge is mirrored into the hash-chained ledger)");
}

function printSecurityVerification(verification: SecurityLedgerVerification): void {
  const checkpoint = verification.checkpoint;
  console.log(
    `security ledger verify (${String(verification.count)} event(s) in ${String(verification.files.length)} file(s))`,
  );
  console.log(`  chain       ${verification.ok ? "ok" : "FAILED"}`);
  const last = verification.last;
  console.log(
    `  last        ${last === null ? "none" : `seq ${String(last.seq)} ${last.at} ${last.action} ns=${last.ns}`}`,
  );
  const checkpointState = checkpoint.present
    ? (checkpoint.ok ? "ok" : `MISMATCH (${checkpoint.reason ?? "unknown"})`)
    : (checkpoint.ok ? "absent (empty ledger)" : "MISSING");
  console.log(`  checkpoint  ${checkpointState}`);
  if (checkpoint.expected !== null) {
    console.log(
      `  expected    seq ${String(checkpoint.expected.seq)} count ${String(checkpoint.expected.count)} hash ${shortHash(checkpoint.expected.hash)}`,
    );
  }
  if (checkpoint.actual !== null) {
    console.log(
      `  actual      seq ${String(checkpoint.actual.seq)} count ${String(checkpoint.actual.count)} hash ${shortHash(checkpoint.actual.hash)}`,
    );
  }
  if (checkpoint.error !== undefined) {
    console.log(`  head error  ${checkpoint.error}`);
  }
  for (const error of verification.errors) {
    console.log(`  error       ${error}`);
  }
  const tails = verification.tails ?? [];
  const truncatedTails = tails.filter((tail) => tail.action === "truncated");
  const tamperedTails = tails.filter((tail) => tail.action === "tampered");
  for (const tail of tails) {
    const detail = tail.action === "tampered"
      ? `complete but invalid: ${tail.reason ?? "unknown"}`
      : `${tail.action === "newline" ? "missing trailing newline" : `truncated, ${String(tail.droppedBytes)} B dropped`}`;
    console.log(`  tail        ${tail.ns} ${detail}`);
  }
  if (!verification.ok) {
    if (truncatedTails.length > 0 && tamperedTails.length === 0 && verification.errors.length <= tails.length) {
      console.log("  next        incomplete ledger tail (crash artifact): security verify --repair-head --confirm truncates it and records security.repaired");
      return;
    }
    console.log("  next        the ledger files were modified or unreadable; treat the evidence as suspect (the chain is not HMAC-anchored)");
    return;
  }
  if (checkpoint.reason === "head-behind") {
    console.log("  next        crash window (ledger ahead of the checkpoint): the next security event re-baselines the head");
  } else if (checkpoint.reason === "head-missing") {
    console.log("  next        the head checkpoint was deleted: the next security event recreates it from the ledger files");
  } else if (!checkpoint.ok) {
    console.log("  next        the ledger tail does not match its checkpoint: a ledger file was deleted or lines were trimmed");
  }
}

/** Human-readable `security verify --repair-head`: the before/after checkpoint
 *  claims, the appended evidence event, every tail the run changed, and — on
 *  failure — whether the store is genuinely untouched (a broken chain is never
 *  rebuilt from) or bytes/evidence already landed. "nothing written" is only
 *  printed when the ledger is byte-identical: a repaired tail (truncated or
 *  newline restored) or an anchored evidence line means the ledger is already
 *  different, so the operator is told not to retry instead. */
function printSecurityRepair(result: SecurityLedgerHeadRepairResult): void {
  const claim = (value: { seq: number; count: number; hash: string } | null): string =>
    value === null ? "absent" : `seq ${String(value.seq)} count ${String(value.count)} hash ${shortHash(value.hash)}`;
  /** One line per tail this run changed, so a failure can prove WHAT it already
   *  did to the ledger ("truncated" dropped bytes / "newline" restored). */
  const describeTail = (tail: SecurityLedgerHeadRepairResult["tornTails"][number]): string =>
    tail.action === "newline"
      ? `newline restored, 0 B dropped`
      : `truncated, ${String(tail.droppedBytes)} B dropped`;
  const tailsWereChanged = result.tornTailRepaired || result.tornTails.length > 0;
  if (!result.ok) {
    const anchored = result.event;
    if (anchored === null) {
      if (tailsWereChanged) {
        // The tails were already truncated/restored before the evidence append
        // failed: the ledger is NOT untouched, so "nothing written" would be a
        // lie. A retry cannot re-record the bytes this run already dropped.
        console.error(
          `security ledger head repair FAILED (ledger already changed, evidence NOT anchored): ${result.error ?? "unknown error"}`,
        );
        for (const tail of result.tornTails) {
          console.error(`  changed     ${tail.ns} ${describeTail(tail)}`);
        }
        const dropped = result.tornTails.some((tail) => tail.action === "truncated");
        console.error(
          `  evidence    the security.repaired evidence line was NOT written — do not retry (${dropped ? "a retry cannot record the bytes this run already dropped" : "a retry cannot record the newline this run restored"})`,
        );
        console.error("  next        fix why state/security/ cannot be appended to, then security verify");
        return;
      }
      console.error(`security ledger head repair refused (nothing written): ${result.error ?? "unknown error"}`);
      const before = result.before;
      if (before.ok) {
        console.error("  checkpoint  ok (the failure is in the chain itself, so the head is not rebuilt)");
      } else {
        console.error(`  checkpoint  ${before.present ? `MISMATCH (${before.reason ?? "unknown"})` : "MISSING"}`);
        console.error(`  expected    ${claim(before.expected)}`);
        console.error(`  actual      ${claim(before.actual)}`);
      }
      return;
    }
    // The evidence line is append-only: it stays on disk even when the head
    // write failed afterwards, so "nothing written" would be a lie and a retry
    // would append a SECOND security.repaired event (C7 P2).
    if (result.after === null) {
      console.error(`security ledger head repair FAILED (head not rebuilt): ${result.error ?? "unknown error"}`);
      for (const tail of result.tornTails) {
        console.error(`  changed     ${tail.ns} ${describeTail(tail)}`);
      }
      console.error(
        `  evidence    event seq ${String(anchored.seq)} ${anchored.action} ns=${anchored.ns} is already anchored on disk — do not retry (a retry appends another event)`,
      );
      console.error("  next        fix why the head cannot be written (state/security-head.json must be a regular file inside the store), then security verify");
      return;
    }
    console.error(`security ledger head repair FAILED (head rebuilt, but the ledger no longer verifies): ${result.error ?? "unknown error"}`);
    for (const tail of result.tornTails) {
      console.error(`  changed     ${tail.ns} ${describeTail(tail)}`);
    }
    console.error(
      `  evidence    event seq ${String(anchored.seq)} ${anchored.action} ns=${anchored.ns} is already anchored on disk — do not retry (a retry appends another event)`,
    );
    console.error("  next        investigate the ledger with security verify; the evidence event stays anchored");
    return;
  }
  if (!result.repaired) {
    console.log("security ledger head repair: nothing to do (chain verified, checkpoint consistent)");
    return;
  }
  console.log(
    `security ledger head repair applied (reason=${result.reason ?? (result.tornTailRepaired ? "torn-tail repair only" : "unknown")})`,
  );
  if (result.tornTails.length > 0) {
    console.log("  torn tail   repaired before the rebuild (see the security.repaired evidence)");
    for (const tail of result.tornTails) {
      console.log(`    ${tail.ns}  ${describeTail(tail)}`);
    }
  } else if (result.tornTailRepaired) {
    console.log("  torn tail   repaired before the rebuild (see the security.repaired evidence)");
  }
  console.log(`  before      ${claim(result.before.expected)} (recorded); actual was ${claim(result.before.actual)}`);
  if (result.after !== null) {
    console.log(`  after       ${claim(result.after.expected)} (checkpoint ${result.after.ok ? "ok" : "STILL BAD"})`);
  }
  if (result.event !== null) {
    console.log(`  event       seq ${String(result.event.seq)} ${result.event.at} ${result.event.action} ns=${result.event.ns}`);
  }
  console.log(`  actor       ${result.actor}`);
  console.log("  next        security verify (the checkpoint should now be ok)");
}

function printError(error: RestoreError, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, code: error.code, message: error.message, details: error.details }, null, 2));
    return;
  }
  console.error(`restore refused (${error.code}): ${error.message}`);
  for (const [key, value] of Object.entries(error.details)) {
    console.error(`  ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
}

async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      // --help is not a failure: print to stdout and exit 0. A real usage
      // error goes to stderr with the full text and exit 2.
      if (err.message.startsWith("usage:")) {
        console.log(err.message);
        return 0;
      }
      console.error(err.message);
      console.error(USAGE);
      return 2;
    }
    throw err;
  }
  // The ledger/conflict/note readers are fail-soft (an unreadable/absent store
  // reads as an empty result), so every operator command below refuses a bad
  // root explicitly instead of reporting a healthy empty one.
  const needsStoreRoot: ReadonlySet<string> = new Set([
    "security.verify",
    "security.list",
    "conflicts.list",
    "conflicts.resolve",
    "notes.list",
    "notes.revoke",
    "notes.compact",
  ]);
  if (needsStoreRoot.has(args.command)) {
    const rootCheck = checkSecurityStoreRoot(args.root);
    if (!rootCheck.ok) {
      console.error(rootCheck.message);
      return rootCheck.exitCode;
    }
  }
  if (args.command === "purge") {
    const rootCheck = checkPurgeStoreRoot(args.root);
    if (!rootCheck.ok) {
      console.error(rootCheck.message);
      return rootCheck.exitCode;
    }
  }
  try {
    if (args.command === "conflicts.list") {
      const bundles = inspectConflictBundles(args.root);
      if (args.json) {
        console.log(JSON.stringify(bundles, null, 2));
      } else {
        printConflictList(bundles);
      }
      return 0;
    }
    if (args.command === "conflicts.resolve") {
      // parseArgs guarantees both; the guard keeps the script honest if the
      // parser ever changes without this branch.
      if (args.id === undefined || args.resolution === undefined) {
        throw new UsageError("--id and --resolution are required for conflicts resolve");
      }
      try {
        const result = await integrationResolveConflict(
          args.root,
          args.id,
          args.resolution,
          args.actor === undefined ? {} : { actor: args.actor },
        );
        if (args.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          printConflictResolve(result);
        }
        return 0;
      } catch (err) {
        // The core refuses a direction that contradicts the committed marker;
        // that is an operator error, not a crash.
        console.error(`conflict resolution failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    if (args.command === "notes.list") {
      let notes: AdHocNoteExtended[];
      try {
        notes = await listNotesExtended(args.root);
      } catch (err) {
        console.error(`cannot list ad-hoc notes: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      if (args.json) {
        console.log(JSON.stringify(notes, null, 2));
      } else {
        printNotes(notes);
      }
      return 0;
    }
    if (args.command === "notes.revoke") {
      if (args.noteId === undefined) {
        throw new UsageError("--id is required for notes revoke");
      }
      let result: NoteRevokeResult;
      try {
        result = await revokeNote(args.root, args.noteId, {
          ...(args.reason === undefined ? {} : { reason: args.reason }),
          // Recorded in the security ledger, not used as an authority.
          ...(args.actor === undefined ? {} : { actor: args.actor }),
        });
      } catch (err) {
        console.error(`note revocation failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printNoteRevoke(result);
      }
      // A refused revocation (applied / not_found / already_revoked) is an
      // operator error, not a crash: exit 1 so scripts can gate on it.
      return result.revoked ? 0 : 1;
    }
    if (args.command === "notes.compact") {
      const days = args.revokedBeforeDays;
      // parseArgs guarantees the value; the guard keeps the script honest if the
      // parser ever changes without this branch.
      if (days === undefined) {
        throw new UsageError("--revoked-before is required for notes compact");
      }
      const actor = args.actor?.trim() ? args.actor.trim() : "operator";
      let result: NoteCompactionResult;
      try {
        result = await compactRevokedNotes(args.root, { olderThanDays: days });
      } catch (err) {
        console.error(`note compaction failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      if (result.deleted > 0) {
        // The bounded audit row is written by the core; the hash-chained ledger
        // mirror is the non-prunable evidence of a destructive operator write
        // (same split as notes.revoked). Fail-soft by contract: a read-only
        // ledger does not turn a completed compaction into a failed command.
        recordSecurityEvent(args.root, {
          action: "notes.compacted",
          ns: "extensions/ad_hoc/notes",
          detail: `deleted=${String(result.deleted)}; bytes=${String(result.bytes)}; revoked_before_days=${String(days)}; cutoff=${result.cutoff}; actor=${actor}`,
        });
      }
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printNoteCompaction(result, days, actor);
      }
      return 0;
    }
    if (args.command === "security.verify") {
      if (args.repairHead) {
        const result = repairSecurityLedgerHead(args.root, args.actor === undefined ? {} : { actor: args.actor });
        if (args.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          printSecurityRepair(result);
        }
        // A refusal (broken chain / unreadable state tree / write failure) is
        // an explicit operator failure; the repaired/no-op path is success.
        return result.ok ? 0 : 1;
      }
      const verification = verifySecurityLedger(args.root);
      if (args.json) {
        console.log(JSON.stringify(verification, null, 2));
      } else {
        printSecurityVerification(verification);
      }
      // A chain/checkpoint mismatch is a finding, not a crash: exit 1 so a
      // script or monitor can gate on it. The recoverable head-behind window
      // also exits 1 (visible) and heals on the next append.
      return verification.ok && verification.checkpoint.ok ? 0 : 1;
    }
    if (args.command === "security.list") {
      // `listSecurityEvents` skips what it cannot read; a replaced/unreadable
      // ledger directory must not be presented as an empty ledger.
      const readError = securityLedgerReadError(args.root);
      if (readError !== null) {
        console.error(`cannot list security ledger events: ${readError}`);
        return 1;
      }
      const events = listSecurityEvents(args.root, {
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.action === undefined ? {} : { action: args.action }),
      });
      if (args.json) {
        console.log(JSON.stringify(events, null, 2));
      } else {
        printSecurityEvents(events);
      }
      return 0;
    }
    if (args.command === "purge") {
      const key = args.rolloutKey;
      if (key === undefined) {
        // parseArgs guarantees the value; keep the dispatch honest if the
        // parser ever changes.
        throw new UsageError("--rollout-key is required for purge");
      }
      const actor = args.actor?.trim() ? args.actor.trim() : "operator";
      let result: PurgeResult | null;
      try {
        result = await purgeRollout(args.root, key, args.exportPaths, undefined, { actor });
      } catch (err) {
        console.error(`purge failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      if (result === null) {
        console.error(`no stage-1 row for rollout key ${key}; nothing was purged`);
        return 1;
      }
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printPurge(result);
      }
      return 0;
    }
    if (args.command === "list") {
      const entries = listRestoreHistory(args.root, args.rel);
      if (args.json) {
        console.log(JSON.stringify(entries, null, 2));
      } else {
        printList(entries);
      }
      return 0;
    }
    const rel = args.rel;
    if (rel === undefined) {
      throw new UsageError("--rel is required for plan/apply");
    }
    const plan = await planRestore(args.root, rel, args.source);
    if (args.command === "plan") {
      if (args.json) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        printPlan(plan, args);
      }
      return 0;
    }
    const result = await executeRestore(args.root, plan, {
      // A dry run does not need the operator to echo the hash: it writes
      // nothing, and the report includes the value a real apply would need.
      confirm: args.dryRun ? (args.confirm ?? plan.confirm) : args.confirm,
      ...(args.actor === undefined ? {} : { actor: args.actor }),
      dryRun: args.dryRun,
      allowDegraded: args.allowDegraded,
      // R3-G5: fail-closed by default; --allow-unsafe is the explicit opt-in
      // (the core audits such a write as restore.applied_unsafe).
      allowUnsafe: args.allowUnsafe,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printResult(result);
    }
    return 0;
  } catch (err) {
    if (err instanceof RestoreError) {
      printError(err, args.json);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
