#!/usr/bin/env bun
/**
 * Operator CLI for the A8 restore surface (MEMORY.md / memory_summary.md) and
 * the R1R-2 conflict convergence surface.
 *
 * This is deliberately NOT a package bin: both are operator actions on a live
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
 * Exit codes: 0 success, 1 refused/failed, 2 usage error.
 */
import { integrationResolveConflict, inspectConflictBundles } from "../src/api.js";
import { rootDir } from "../src/core/paths.js";
import {
  RESTORE_RELS,
  RestoreError,
  executeRestore,
  listRestoreHistory,
  planRestore,
} from "../src/core/restore.js";
import type { RestoreHistoryEntry, RestorePlan, RestoreRel, RestoreResult } from "../src/core/restore.js";
import type { ConflictBundleInfo, ConflictResolution, ConflictResolveResult } from "../src/api.js";

const USAGE = [
  "usage: bun scripts/memcurio-restore.ts <command> [options]",
  "",
  "commands:",
  "  list    list the state/history ring entries available for restore",
  "  plan    resolve a source + current file into a CAS-bound restore plan",
  "  apply   run the plan under the workspace write lease (requires --confirm)",
  "  conflicts list     list parked generation-conflict bundles",
  "  conflicts resolve  converge one bundle to its legal side (--id + --resolution)",
  "",
  "options:",
  "  --root <dir>        store root (default: $MEMCURIO_ROOT or ~/.memcurio)",
  "  --rel <file>        MEMORY.md | memory_summary.md (required for plan/apply)",
  "  --source <name>     \"latest\" or a state/history entry name (default: latest)",
  "  --confirm <sha12>   current file sha256 prefix printed by plan (required for apply)",
  "  --id <bundle>       conflict bundle id (required for conflicts resolve)",
  "  --resolution <value>",
  "                      rollback-to-before | accept-current (required; the",
  "                      committed SQLite marker decides which one is legal)",
  "  --actor <name>      operator identity recorded in the audit row (default: operator)",
  "  --dry-run           validate everything inside the lease, write nothing",
  "  --allow-degraded    accept history whose citations exist only as files",
  "  --allow-unsafe      write history bytes that match an injection pattern",
  "                      (default: refuse; audited as restore.applied_unsafe)",
  "  --json              machine-readable output",
  "  -h, --help          show this help",
].join("\n");

class UsageError extends Error {}

type CliCommand = "list" | "plan" | "apply" | "conflicts.list" | "conflicts.resolve";

interface CliArgs {
  command: CliCommand;
  root: string;
  rel?: RestoreRel;
  source: string;
  confirm?: string;
  id?: string;
  resolution?: ConflictResolution;
  actor?: string;
  dryRun: boolean;
  allowDegraded: boolean;
  /** R3-G5: write history bytes that trip the injection scan (fail-closed by
   *  default). Only meaningful for apply. */
  allowUnsafe: boolean;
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

/** One positional command word pair: `conflicts list|resolve` is the only
 *  two-word command; a stray extra word is a usage error instead of being
 *  silently ignored. */
function parseCommand(positionals: readonly string[]): CliCommand {
  const first = positionals[0];
  if (first === undefined) {
    throw new UsageError("missing command");
  }
  if (first === "conflicts") {
    const second = positionals[1];
    if (second === "list" || second === "resolve") {
      if (positionals.length > 2) {
        throw new UsageError(`unexpected argument: ${positionals[2] ?? ""}`);
      }
      return second === "list" ? "conflicts.list" : "conflicts.resolve";
    }
    throw new UsageError(second === undefined
      ? "conflicts requires a subcommand (list or resolve)"
      : `unknown conflicts subcommand: ${second}`);
  }
  if (first === "list" || first === "plan" || first === "apply") {
    if (positionals.length > 1) {
      throw new UsageError(`unexpected argument: ${positionals[1] ?? ""}`);
    }
    return first;
  }
  throw new UsageError(`unknown command: ${first}`);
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
  let dryRun = false;
  let allowDegraded = false;
  let allowUnsafe = false;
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
    json,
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
  if ((command === "plan" || command === "apply") && args.rel === undefined) {
    throw new UsageError("--rel is required for plan/apply");
  }
  if (command === "apply" && !dryRun && args.confirm === undefined) {
    throw new UsageError("--confirm is required for apply (copy it from the plan output)");
  }
  if (args.allowUnsafe && command !== "apply") {
    // A dangerous opt-in must never look like it did something on a read-only
    // command: refuse loudly instead of silently ignoring it.
    throw new UsageError("--allow-unsafe is only valid for apply");
  }
  if (command === "conflicts.resolve") {
    if (id === undefined) {
      throw new UsageError("--id is required for conflicts resolve");
    }
    args.id = id;
    args.resolution = assertResolution(resolution);
  } else if (id !== undefined || resolution !== undefined) {
    throw new UsageError("--id/--resolution are only valid for conflicts resolve");
  }
  return args;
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
  if (args.dryRun) {
    next.push("--dry-run");
  }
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
